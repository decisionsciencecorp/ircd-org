// Inline SVG icons for UI chrome, built with createElementNS (no markup
// strings). Emoji are used only for reactions, never for controls.

const NS = 'http://www.w3.org/2000/svg';

// Each icon: a list of [tag, attributes]. 24x24 grid, stroked with currentColor.
const ICONS = {
  home: [['path', { d: 'M3 11 12 4l9 7' }], ['path', { d: 'M5 10v10h14V10' }], ['path', { d: 'M10 20v-5h4v5' }]],
  dms: [['path', { d: 'M4 5h16v11H9l-4 4v-4H4z' }]],
  bell: [['path', { d: 'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z' }], ['path', { d: 'M10 21h4' }]],
  bookmark: [['path', { d: 'M6 3h12v18l-6-5-6 5z' }]],
  search: [['circle', { cx: 11, cy: 11, r: 7 }], ['path', { d: 'm20 20-4-4' }]],
  smile: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['path', { d: 'M8 14.5c2 2.5 6 2.5 8 0' }],
    ['path', { d: 'M9 9.5v.5M15 9.5v.5' }],
  ],
  thread: [['path', { d: 'M4 5h16v10h-8l-5 4v-4H4z' }], ['path', { d: 'M8 9h8M8 12h5' }]],
  // A text-only custom status: a speech bubble with a dot.
  status: [['path', { d: 'M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-7l-4 3v-3H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z' }], ['circle', { cx: 12, cy: 10.5, r: 1.4, fill: 'currentColor', stroke: 'none' }]],
  user: [['circle', { cx: 12, cy: 8, r: 4 }], ['path', { d: 'M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6' }]],
  more: [
    ['circle', { cx: 5, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 12, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 19, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }],
  ],
  pin: [['path', { d: 'M9 3h6l-1 6 3 3v2H7v-2l3-3z' }], ['path', { d: 'M12 14v7' }]],
  edit: [['path', { d: 'M4 20h4L19 9l-4-4L4 16z' }], ['path', { d: 'm13.5 6.5 4 4' }]],
  forward: [['path', { d: 'm14 5 6 6-6 6' }], ['path', { d: 'M20 11H10a6 6 0 0 0-6 6v2' }]],
  trash: [['path', { d: 'M4 7h16' }], ['path', { d: 'M9 7V4h6v3' }], ['path', { d: 'm6 7 1 13h10l1-13' }]],
  unread: [['circle', { cx: 12, cy: 12, r: 9 }], ['circle', { cx: 12, cy: 12, r: 3.5, fill: 'currentColor' }]],
  attach: [['path', { d: 'm16 7-7.5 7.5a2.1 2.1 0 0 0 3 3L19 10a4.2 4.2 0 0 0-6-6l-7.5 7.5a6.4 6.4 0 0 0 9 9L20 15' }]],
  download: [['path', { d: 'M12 4v11' }], ['path', { d: 'm7 10 5 5 5-5' }], ['path', { d: 'M5 20h14' }]],
  close: [['path', { d: 'M6 6l12 12M18 6 6 18' }]],
  clock: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 7v5l3 2' }]],
  members: [
    ['circle', { cx: 9, cy: 8, r: 3.5 }],
    ['path', { d: 'M3 20c0-5 12-5 12 0' }],
    ['circle', { cx: 17, cy: 9, r: 2.5 }],
    ['path', { d: 'M16.5 14c2.5 0 4.5 1.5 4.5 5' }],
  ],
  menu: [['path', { d: 'M4 6h16M4 12h16M4 18h16' }]],
  hash: [['path', { d: 'M9 4 7 20M17 4l-2 16M4 9h16M3 15h16' }]],
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  lock: [['rect', { x: 5, y: 11, width: 14, height: 9, rx: 2 }], ['path', { d: 'M8 11V8a4 4 0 0 1 8 0v3' }]],
  // A telephone handset (calls).
  phone: [['path', { d: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z' }]],
  file: [['path', { d: 'M6 3h8l5 5v13H6z' }], ['path', { d: 'M14 3v5h5' }]],
  at: [['circle', { cx: 12, cy: 12, r: 4 }], ['path', { d: 'M16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1' }]],
  megaphone: [['path', { d: 'M3 10v4h4l8 5V5L7 10z' }], ['path', { d: 'M18 9a4 4 0 0 1 0 6' }]],
  down: [['path', { d: 'M12 5v14' }], ['path', { d: 'm6 13 6 6 6-6' }]],
  check: [['path', { d: 'm5 12 5 5 9-10' }]],
  back: [['path', { d: 'M15 5 8 12l7 7' }]],
  bellOff: [['path', { d: 'M6 16v-5a6 6 0 0 1 9.5-4.9M18 11v5l2 2H8' }], ['path', { d: 'M10 21h4' }], ['path', { d: 'M3 3l18 18' }]],
  moon: [['path', { d: 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z' }]],
  chevronDown: [['path', { d: 'm6 9 6 6 6-6' }]],
  chevronRight: [['path', { d: 'm9 6 6 6-6 6' }]],
  folder: [['path', { d: 'M3 6h6l2 2h10v11H3z' }]],
  link: [['path', { d: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7L11.5 6.8' }], ['path', { d: 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5' }]],
};

/** An <svg> icon. `size` in px; decorative (aria-hidden) unless `label` is given. */
export function icon(name, { size = 18, label = null, className = '' } = {}) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('class', `icon${className ? ` ${className}` : ''}`);
  svg.setAttribute('focusable', 'false');
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else {
    svg.setAttribute('aria-hidden', 'true');
  }
  for (const [tag, attrs] of ICONS[name] || []) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.appendChild(el);
  }
  return svg;
}

/** Replace the children of every [data-icon] element with that icon (static HTML). */
export function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) {
    const size = Number(el.dataset.iconSize) || 18;
    el.replaceChildren(icon(el.dataset.icon, { size }));
  }
}
