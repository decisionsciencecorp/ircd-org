// DOM side of the mobile shell: bottom nav, the touch action sheet, the
// visual-viewport tracker (composer above the soft keyboard), browser-back
// sync for sheets, and service worker registration. Decisions live in
// core/mobile.js; this file only draws them. Text via textContent only.

import { historyPlan, viewportBox } from '../core/mobile.js';
import { flattenText } from '../core/multiline.js';
import { h, setText } from './dom.js';
import { icon } from './icons.js';

// ---------------------------------------------------------------- bottom nav

/**
 * Draw the bottom nav. Buttons are rebuilt only when the set of tabs changes,
 * so focus and taps survive re-renders.
 */
export function renderBottomNav(nav, { items, active, activityCount = 0, laterCount = 0, onSelect }) {
  const sig = items.map((t) => t.id).join(',');
  if (nav.dataset.sig !== sig) {
    nav.dataset.sig = sig;
    nav.replaceChildren(
      ...items.map((t) =>
        h(
          'button',
          {
            type: 'button',
            class: 'bnav-btn',
            dataset: { testid: `bnav-${t.id}`, tab: t.id },
            'aria-label': t.label,
            onclick: () => onSelect(t.id),
          },
          h('span', { class: 'bnav-icon' }, icon(t.icon, { size: 22 })),
          h('span', { class: 'bnav-label' }, t.label),
          t.id === 'activity' || t.id === 'later' ? h('span', { class: 'bnav-badge', dataset: { testid: `bnav-${t.id}-badge`, tab: t.id }, hidden: true }) : null,
        ),
      ),
    );
  }
  for (const b of nav.querySelectorAll('.bnav-btn')) {
    const on = b.dataset.tab === active;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  // Activity: unread items; Later: reminders that came due.
  for (const badge of nav.querySelectorAll('.bnav-badge')) {
    const n = badge.dataset.tab === 'later' ? laterCount : activityCount;
    badge.hidden = !(n > 0);
    setText(badge, n > 99 ? '99+' : String(n));
    badge.dataset.count = String(n);
  }
}

// ---------------------------------------------------------------- action sheet

/**
 * Fill and open the touch action sheet for a message.
 * `items` come from messageActions({sheet: true}); 'react' becomes the
 * emoji row at the top rather than a list row.
 */
export function openActionSheet(dialog, { msg, items, reactions, onReact, onAction }) {
  const close = () => {
    if (dialog.open) dialog.close();
  };
  const run = (fn) => () => {
    close();
    fn();
  };
  const preview = msg.text ? flattenText(msg.text).slice(0, 140) : '';
  const rows = items.filter((it) => it.id !== 'react');
  const showReactions = items.some((it) => it.id === 'react');
  dialog.replaceChildren(
    h(
      'div',
      { class: 'sheet-body' },
      h('div', { class: 'sheet-grip', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'sheet-preview', dataset: { testid: 'sheet-preview' } },
        h('strong', {}, msg.author || ''),
        preview ? h('span', { class: 'muted' }, ` ${preview}`) : null,
      ),
      showReactions
        ? h(
            'div',
            { class: 'sheet-reactions', role: 'group', 'aria-label': 'Add reaction', dataset: { testid: 'sheet-reactions' } },
            reactions.map((emoji) =>
              h(
                'button',
                {
                  type: 'button',
                  class: 'sheet-reaction',
                  'aria-label': `React with ${emoji}`,
                  dataset: { testid: 'sheet-reaction', emoji },
                  onclick: run(() => onReact(emoji)),
                },
                emoji,
              ),
            ),
          )
        : null,
      h(
        'div',
        { class: 'sheet-list', role: 'menu' },
        rows.map((it) =>
          h(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              class: it.danger ? 'sheet-item danger' : 'sheet-item',
              dataset: { testid: `sheet-${it.id}`, action: it.id },
              onclick: run(() => onAction(it.id)),
            },
            icon(it.icon, { size: 20 }),
            h('span', {}, it.label),
          ),
        ),
      ),
      h('button', { type: 'button', class: 'btn sheet-cancel', dataset: { testid: 'sheet-cancel' }, onclick: close }, 'Cancel'),
    ),
  );
  dialog.showModal();
}

/** Close the sheet on a tap outside its body (the dialog's backdrop). */
export function wireActionSheet(dialog) {
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.replaceChildren());
}

// ---------------------------------------------------------------- visual viewport

/**
 * Size the shell to the visual viewport, so the composer stays above the soft
 * keyboard on browsers that overlay it (iOS Safari). Scroll panes that were
 * at the bottom stay there. Returns a function that re-measures.
 */
export function trackViewport(app, { panes = [], onKeyboard = () => {} } = {}) {
  const vv = window.visualViewport;
  let keyboard = false;
  function apply() {
    const box = viewportBox({ innerHeight: window.innerHeight, vv });
    const pinned = panes.filter((p) => p && p.scrollHeight - p.scrollTop - p.clientHeight < 48);
    if (box.height === null) {
      app.style.removeProperty('--vv-h');
      app.style.removeProperty('--vv-top');
    } else {
      app.style.setProperty('--vv-h', `${box.height}px`);
      app.style.setProperty('--vv-top', `${box.top}px`);
    }
    app.classList.toggle('kb-open', box.keyboard);
    for (const p of pinned) p.scrollTop = p.scrollHeight;
    if (box.keyboard !== keyboard) {
      keyboard = box.keyboard;
      onKeyboard(keyboard);
    }
  }
  if (vv) {
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
  }
  window.addEventListener('resize', apply);
  apply();
  return apply;
}

// ---------------------------------------------------------------- browser back

/**
 * Keep browser history in step with the sheet stack so the system back
 * button (and swipe back) closes the top sheet. Our entries carry
 * {sheetDepth}. `onBack(depth)` closes sheets until at most `depth` remain.
 */
export function createHistorySync({ onBack }) {
  let ignorePops = 0;
  const depthOf = (st) => (st && Number.isInteger(st.sheetDepth) ? st.sheetDepth : 0);
  // A reload starts with no sheets open.
  if (depthOf(history.state) !== 0) history.replaceState({ ...(history.state || {}), sheetDepth: 0 }, '');
  window.addEventListener('popstate', (e) => {
    if (ignorePops > 0) {
      ignorePops -= 1;
      return;
    }
    onBack(depthOf(e.state));
  });
  return {
    /** Match history to `want` open sheets. */
    sync(want) {
      if (ignorePops > 0) return;
      const plan = historyPlan(depthOf(history.state), want);
      if (!plan) return;
      if (plan.push) {
        const base = depthOf(history.state);
        for (let i = 1; i <= plan.push; i++) history.pushState({ sheetDepth: base + i }, '');
      } else {
        ignorePops += 1;
        history.go(-plan.back);
      }
    },
    /** Back from a UI button: let history drive it when we own the entry. */
    back(closeTop) {
      if (depthOf(history.state) > 0 && ignorePops === 0) history.back();
      else closeTop();
    },
  };
}

// ---------------------------------------------------------------- PWA

/** Register the shell-only service worker. Failures are logged, never fatal. */
export function registerServiceWorker(nav = navigator) {
  if (!('serviceWorker' in nav) || !window.isSecureContext) return null;
  return nav.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => {
    console.warn('service worker registration failed:', e.message);
    return null;
  });
}
