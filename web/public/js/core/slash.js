// Composer slash commands: the palette list, parsing and execution.
// Pure apart from the `client` it is handed, so it is testable in node.
//
// A composer line that starts with '/' is a command and is never sent as a
// chat message; '//' escapes a literal leading slash ("//shrug" sends
// "/shrug"). Unknown commands and commands owned by later slices return an
// inline error instead.

import { isChannelName } from './irc.js';
import { isGroupDmName } from './meta.js';
import { DND_PRESETS } from './notify-prefs.js';
import { parseStatusArgs } from './profiles.js';
import { parseRemind } from './reminders.js';
import { checkNewName, RENAME_TEXT } from './rename.js';
import { isValidNick } from './text.js';

/**
 * Commands shown in the palette, in order. `args` is the usage hint; `pending`
 * marks commands whose feature has not shipped yet (they only error).
 */
export const COMMANDS = Object.freeze([
  { name: 'away', args: '[message]', description: 'Set yourself away' },
  { name: 'active', args: '', description: 'Clear your away status' },
  { name: 'me', args: '<action>', description: 'Send an action, like "/me waves"' },
  { name: 'dm', args: '<nick> [message]', description: 'Open a direct message' },
  { name: 'msg', args: '<nick> <message>', description: 'Send a direct message' },
  { name: 'topic', args: '<text>', description: 'Set the channel topic' },
  { name: 'invite', args: '<nick>', description: 'Invite someone to this channel' },
  { name: 'kick', args: '<nick> [reason]', description: 'Remove someone from this channel' },
  { name: 'rename', args: '<new-name> [reason]', description: 'Rename this channel (operators)' },
  { name: 'leave', args: '', description: 'Leave this conversation' },
  { name: 'mute', args: '', description: 'Mute or unmute this conversation' },
  { name: 'dnd', args: '[30m|1h|2h|tomorrow|quiet|off]', description: 'Pause notifications (default 1h)' },
  { name: 'status', args: '[emoji] [text] | clear', description: 'Set or clear your status' },
  { name: 'remind', args: 'me <what> in 20 minutes | at 15:00 | tomorrow', description: 'Set a reminder for yourself' },
].map((c) => Object.freeze(c)));

const BY_NAME = new Map(COMMANDS.map((c) => [c.name, c]));

export const SLASH_ERRORS = Object.freeze({
  unknown: (name) => `Unknown command /${name}. Type / to see the commands.`,
  empty: 'Type a command after /. Type // to send a message that starts with /.',
  pending: (name) => `/${name} is not available yet.`,
  noConversation: 'Open a conversation first.',
  needsChannel: (name) => `/${name} only works in a channel.`,
  notConnected: 'Not connected. Try again once you are back online.',
  badNick: (nick) => `"${nick}" is not a valid nickname.`,
  usage: (c) => `Usage: /${c.name} ${c.args}`.trim(),
  failed: (name) => `/${name} could not be sent.`,
  noSidecar: (name) => `/${name} needs the history service, which is not available right now.`,
});

/** Look up a command by name (case-insensitive). */
export function findCommand(name) {
  return BY_NAME.get(String(name || '').toLowerCase()) || null;
}

/**
 * The palette query while the caret is still in the command word of a line
 * that starts with '/': {start: 0, query}. Null otherwise (also for '//').
 */
export function activeSlashQuery(text, caret) {
  const s = String(text);
  const end = Math.min(caret ?? s.length, s.length);
  if (!s.startsWith('/') || s.startsWith('//') || end < 1) return null;
  const head = s.slice(0, end);
  const m = /^\/([^\s/]*)$/.exec(head);
  if (!m) return null;
  // Only while the caret is at the end of the command word.
  if (end < s.length && !/\s/.test(s[end])) return null;
  return { start: 0, query: m[1] };
}

/** Commands matching `query`: prefix matches first, then substring matches. */
export function filterCommands(query, commands = COMMANDS) {
  const q = String(query || '').toLowerCase();
  if (!q) return [...commands];
  const prefix = commands.filter((c) => c.name.startsWith(q));
  const inner = commands.filter((c) => !c.name.startsWith(q) && c.name.includes(q));
  return [...prefix, ...inner];
}

/** Text the palette puts in the composer when `cmd` is picked. */
export function completeCommand(cmd) {
  return cmd.args ? `/${cmd.name} ` : `/${cmd.name}`;
}

/**
 * Split composer text into a command, or return null when it is a message.
 * '//text' is a message whose text is '/text' ({escaped}).
 * -> null | {escaped: string} | {name, args}
 */
export function parseSlash(text) {
  const lead = String(text ?? '');
  if (!lead.startsWith('/')) return null;
  if (lead.startsWith('//')) return { escaped: lead.slice(1) };
  const m = /^\/(\S*)([\s\S]*)$/.exec(lead);
  return { name: m[1].toLowerCase(), args: m[2].trim() };
}

/** First whitespace-separated word and the rest. */
function splitWord(s) {
  const m = /^(\S+)\s*([\s\S]*)$/.exec(String(s || '').trim());
  return m ? [m[1], m[2].trim()] : ['', ''];
}

function cleanNick(word) {
  return String(word || '').replace(/^@/, '');
}

const fail = (error) => ({ ok: false, error });
const done = { ok: true };

/**
 * Run a parsed command.
 * ctx: {client, conversation: {name, type, joined}|null, replyTo: msgid|null,
 *       leave(conv)?: the app's own leave flow (confirmations, navigation),
 *       notify?: the features object (isOk, muteOf, mute, unmute,
 *       pauseNotifications, resumeNotifications); its calls report their own errors,
 *       profiles?: {isOk(), setStatus({emoji, text}), clearStatus(), openStatus()};
 *       its calls report their own errors,
 *       reminders?: {isOk(), add({text, at})}; add reports its own result,
 *       rename?: {renameChannel(conv, name, reason) -> {ok, error?}} (the
 *       features object: operator, archived and cap checks),
 *       now?: () => ms}
 * -> {ok: true} | {ok: false, error}
 * Never sends a chat message for an unknown or pending command.
 */
export function runSlash(parsed, { client, conversation = null, replyTo = null, leave = null, notify = null, profiles = null, reminders = null, rename = null, now = Date.now } = {}) {
  if (!parsed || parsed.escaped !== undefined) return fail(SLASH_ERRORS.empty);
  const { name, args } = parsed;
  if (!name) return fail(SLASH_ERRORS.empty);
  const cmd = findCommand(name);
  if (!cmd) return fail(SLASH_ERRORS.unknown(name));
  if (cmd.pending) return fail(SLASH_ERRORS.pending(cmd.name));

  const conv = conversation;
  const ready = () => (typeof client.isReady === 'function' ? client.isReady() : true);
  const channel = () => {
    if (!conv) return SLASH_ERRORS.noConversation;
    if (conv.type !== 'channel' || !isChannelName(conv.name) || isGroupDmName(conv.name)) return SLASH_ERRORS.needsChannel(cmd.name);
    return null;
  };

  switch (cmd.name) {
    case 'away':
      if (!ready()) return fail(SLASH_ERRORS.notConnected);
      client.setAway(args || 'Away');
      return done;

    case 'active':
      if (!ready()) return fail(SLASH_ERRORS.notConnected);
      client.setAway(null);
      return done;

    case 'me': {
      if (!args) return fail(SLASH_ERRORS.usage(cmd));
      if (!conv) return fail(SLASH_ERRORS.noConversation);
      if (!ready()) return fail(SLASH_ERRORS.notConnected);
      return client.sendAction(conv.name, args, { replyTo }) > 0 ? done : fail(SLASH_ERRORS.failed(cmd.name));
    }

    case 'dm':
    case 'msg': {
      const [word, text] = splitWord(args);
      const nick = cleanNick(word);
      if (!nick || (cmd.name === 'msg' && !text)) return fail(SLASH_ERRORS.usage(cmd));
      if (!isValidNick(nick, 50)) return fail(SLASH_ERRORS.badNick(word));
      if (text && !ready()) return fail(SLASH_ERRORS.notConnected);
      const target = client.openDm(nick, { focus: cmd.name === 'dm' });
      if (!target) return fail(SLASH_ERRORS.badNick(word));
      if (text && !(client.sendMessage(target, text) > 0)) return fail(SLASH_ERRORS.failed(cmd.name));
      return done;
    }

    case 'topic': {
      const err = channel();
      if (err) return fail(err);
      if (!args) return fail(SLASH_ERRORS.usage(cmd));
      if (!ready()) return fail(SLASH_ERRORS.notConnected);
      client.setTopic(conv.name, args);
      return done;
    }

    case 'rename': {
      if (conv && conv.type === 'channel' && isGroupDmName(conv.name)) return fail(RENAME_TEXT.groupDm);
      const err = channel();
      if (err) return fail(err);
      const [word, reason] = splitWord(args);
      if (!word) return fail(SLASH_ERRORS.usage(cmd));
      if (!ready()) return fail(SLASH_ERRORS.notConnected);
      if (rename && typeof rename.renameChannel === 'function') {
        const res = rename.renameChannel(conv, word, reason);
        return res && res.ok ? done : fail((res && res.error) || SLASH_ERRORS.failed(cmd.name));
      }
      const checked = checkNewName(conv.name, word);
      if (!checked.ok) return fail(checked.error);
      return typeof client.rename === 'function' && client.rename(conv.name, checked.name, reason) ? done : fail(SLASH_ERRORS.failed(cmd.name));
    }

    case 'invite': {
      const err = channel();
      if (err) return fail(err);
      const [word, extra] = splitWord(args);
      const nick = cleanNick(word);
      if (!nick || extra) return fail(SLASH_ERRORS.usage(cmd));
      if (!isValidNick(nick, 50)) return fail(SLASH_ERRORS.badNick(word));
      if (!ready()) return fail(SLASH_ERRORS.notConnected);
      return client.invite(nick, conv.name) ? done : fail(SLASH_ERRORS.failed(cmd.name));
    }

    case 'kick': {
      const err = channel();
      if (err) return fail(err);
      const [word, reason] = splitWord(args);
      const nick = cleanNick(word);
      if (!nick) return fail(SLASH_ERRORS.usage(cmd));
      if (!isValidNick(nick, 50)) return fail(SLASH_ERRORS.badNick(word));
      if (!ready()) return fail(SLASH_ERRORS.notConnected);
      return client.kick(conv.name, nick, reason) ? done : fail(SLASH_ERRORS.failed(cmd.name));
    }

    case 'leave':
      if (!conv) return fail(SLASH_ERRORS.noConversation);
      if (args) return fail(SLASH_ERRORS.usage(cmd));
      if (leave) leave(conv);
      else client.leave(conv.name);
      return done;

    case 'mute':
      if (!conv) return fail(SLASH_ERRORS.noConversation);
      if (args) return fail(SLASH_ERRORS.usage(cmd));
      if (!notify || !notify.isOk()) return fail(SLASH_ERRORS.noSidecar(cmd.name));
      if (notify.muteOf(conv).muted) notify.unmute(conv);
      else notify.mute(conv);
      return done;

    case 'dnd': {
      const choice = args.toLowerCase() || '1h';
      if (choice !== 'off' && !DND_PRESETS.some((p) => p.id === choice)) return fail(SLASH_ERRORS.usage(cmd));
      if (!notify || !notify.isOk()) return fail(SLASH_ERRORS.noSidecar(cmd.name));
      if (choice === 'off') notify.resumeNotifications();
      else notify.pauseNotifications(choice);
      return done;
    }

    case 'status': {
      if (!profiles || !profiles.isOk()) return fail(SLASH_ERRORS.noSidecar(cmd.name));
      const p = parseStatusArgs(args);
      if (p.error) return fail(p.error);
      if (p.open) profiles.openStatus();
      else if (p.clear) profiles.clearStatus();
      else profiles.setStatus(p.set);
      return done;
    }

    case 'remind': {
      const r = parseRemind(args, now());
      if (!r.ok) return fail(r.error);
      if (!reminders || !reminders.isOk()) return fail(SLASH_ERRORS.noSidecar(cmd.name));
      reminders.add({ text: r.text, at: r.at });
      return done;
    }

    /* c8 ignore next 2 -- every listed command has a case */
    default:
      return fail(SLASH_ERRORS.unknown(name));
  }
}
