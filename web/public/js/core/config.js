// Runtime config (/config.json) handling and connection URL policy.

import { normalizeChannelName } from './text.js';

export const DEFAULT_CONFIG = Object.freeze({
  workspace: 'Toight',
  ircUrl: '/irc',
  apiUrl: '/api',
  defaultChannels: ['#general'],
  allowInsecure: false,
  apiEnabled: false,
  sendLimit: 24,
});

/** Validate and fill a /config.json object. Unknown keys are ignored. */
export function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d);
  const chans = Array.isArray(c.defaultChannels) ? c.defaultChannels : DEFAULT_CONFIG.defaultChannels;
  return {
    workspace: str(c.workspace, DEFAULT_CONFIG.workspace).slice(0, 80),
    ircUrl: str(c.ircUrl, DEFAULT_CONFIG.ircUrl),
    apiUrl: str(c.apiUrl, DEFAULT_CONFIG.apiUrl),
    defaultChannels: [...new Set(chans.map((x) => normalizeChannelName(String(x))).filter(Boolean))],
    allowInsecure: c.allowInsecure === true,
    // Sidecar features are on only when the gateway says an API upstream exists.
    apiEnabled: c.apiEnabled === true,
    // Lines per 10 s; keep below ircd's flood_lines_per_window.
    sendLimit: Number.isInteger(c.sendLimit) && c.sendLimit >= 5 && c.sendLimit <= 1000 ? c.sendLimit : DEFAULT_CONFIG.sendLimit,
  };
}

export const BRAND = 'Toight';

/** True when the workspace name already is the product name. */
export function isBrandName(workspace) {
  return workspace.toLowerCase() === BRAND.toLowerCase();
}

/** Browser tab title: the workspace, then the product name. */
export function pageTitle(workspace, alert = false) {
  const name = isBrandName(workspace) ? BRAND : `${workspace} · ${BRAND}`;
  return alert ? `● ${name}` : name;
}

/**
 * Resolve ircUrl against the page location. http(s) URLs map to ws(s);
 * a relative path takes wss: when the page is https.
 */
export function resolveIrcUrl(ircUrl, location) {
  const base = `${location.protocol}//${location.host}/`;
  const u = new URL(ircUrl, base);
  if (u.protocol === 'https:') u.protocol = 'wss:';
  else if (u.protocol === 'http:') u.protocol = 'ws:';
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
    throw new Error(`unsupported IRC URL scheme: ${u.protocol}`);
  }
  // A relative URL on an https page must never downgrade.
  if (location.protocol === 'https:' && u.protocol === 'ws:' && u.host === location.host) {
    u.protocol = 'wss:';
  }
  u.hash = '';
  return u.href;
}

/** True when SASL credentials may be sent over this URL. */
export function credentialsAllowed(url, allowInsecure) {
  return url.startsWith('wss:') || allowInsecure === true;
}
