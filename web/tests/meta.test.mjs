// Message metadata: sidecar merging, reactions, edits, deletes, threads,
// the unread divider, and conversation labels.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addReaction,
  applyDelete,
  applyEdit,
  applyInfo,
  COMMON_REACTIONS,
  convLabel,
  GROUP_DM_FALLBACK,
  groupDmInfo,
  groupDmPeople,
  isGroupDmName,
  dividerBefore,
  fromApiMessage,
  hasReacted,
  isAuthor,
  lineText,
  mergeApiMessages,
  nickFromPrefix,
  parseConvLabel,
  reactTag,
  removeReaction,
  replyTag,
  resolveRoot,
  TAGS,
  threadItems,
  timelineItems,
  unreactTag,
} from '../public/js/core/meta.js';
import { addMessage, createLog, makeMessage, oldestMsgid, oldestSelector } from '../public/js/core/messages.js';
import { apiMsg } from './helpers/fake-sidecar.mjs';

test('tag readers accept the draft and plain spellings', () => {
  assert.equal(replyTag({ '+draft/reply': 'dsc1' }), 'dsc1');
  assert.equal(replyTag({ '+reply': 'dsc2' }), 'dsc2');
  assert.equal(replyTag({ '+draft/reply': '' }), null);
  assert.equal(replyTag(null), null);
  assert.equal(reactTag({ '+react': '🎉' }), '🎉');
  assert.equal(unreactTag({ '+draft/unreact': '👍' }), '👍');
  assert.equal(TAGS.edit, '+dsc/edit');
  assert.ok(COMMON_REACTIONS.every((r) => new TextEncoder().encode(r).length <= 32));
});

test('prefixes and stored line text', () => {
  assert.equal(nickFromPrefix('bob!bob@h'), 'bob');
  assert.equal(nickFromPrefix('bob@h'), 'bob');
  assert.equal(nickFromPrefix('server.name'), 'server.name');
  assert.equal(nickFromPrefix(null), '');
  assert.deepEqual(lineText('\u0001ACTION waves\u0001'), { kind: 'action', text: 'waves' });
  assert.deepEqual(lineText('hi'), { kind: 'privmsg', text: 'hi' });
  assert.deepEqual(lineText(undefined), { kind: 'privmsg', text: '' });
});

test('fromApiMessage maps sidecar objects to log fields', () => {
  const file = { id: 'f'.repeat(32), name: 'a.png', mime: 'image/png', url: '/v1/files/x' };
  const m = fromApiMessage(
    apiMsg('dse-1', 'bob', 'got a minute?', {
      reply_to: 'dse-0',
      reply_count: 2,
      reactions: [{ reaction: '👍', count: 1, accounts: ['alice'] }, { nope: 1 }],
      pinned: true,
      file,
    }),
  );
  assert.equal(m.author, 'bob');
  assert.equal(m.time, Date.parse('2026-12-28T11:00:00.000Z'));
  assert.equal(m.replyTo, 'dse-0');
  assert.equal(m.replyCount, 2);
  assert.deepEqual(m.reactions, [{ reaction: '👍', count: 1, accounts: ['alice'] }]);
  assert.equal(m.pinned, true);
  assert.equal(m.fileId, file.id);
  assert.equal(m.detached, false);

  const del = fromApiMessage(apiMsg('dse-2', 'bob', '', { deleted: true, pinned: true, reactions: [{ reaction: 'x', count: 1, accounts: ['a'] }] }), { detached: true });
  assert.equal(del.deleted, true);
  assert.equal(del.pinned, false);
  assert.deepEqual(del.reactions, []);
  assert.equal(del.detached, true);

  const act = fromApiMessage(apiMsg('d3', 'bob', '\u0001ACTION waves\u0001', { ts: 'nope', prefix: '', tags: { '+dsc/file': 'abc' } }));
  assert.equal(act.kind, 'action');
  assert.equal(act.text, 'waves');
  assert.equal(act.time, 0);
  assert.equal(act.author, 'bob', 'falls back to the account');
  assert.equal(act.fileId, 'abc');
  const notice = fromApiMessage({ ...apiMsg('d4', 'bob', 'n'), command: 'NOTICE', tags: null, account: null, prefix: '' });
  assert.equal(notice.kind, 'notice');
  assert.equal(notice.author, null);
  assert.deepEqual(notice.tags, {});
  // Reaction counts fall back to the accounts list.
  assert.equal(fromApiMessage(apiMsg('d5', 'b', 't', { reactions: [{ reaction: 'r', accounts: ['a', 'b'] }] })).reactions[0].count, 2);
  assert.equal(fromApiMessage(apiMsg('d6', 'b', 't', { reactions: [{ reaction: 'r' }] })).reactions[0].count, 0);
});

test('applyInfo takes sidecar state for a message', () => {
  const m = makeMessage({ msgid: 'dsc1', author: 'bob', text: 'old' });
  assert.equal(applyInfo(null, {}), false);
  assert.equal(applyInfo(m, null), false);
  applyInfo(m, { msgid: 'dsc1', reply_to: null, reply_count: 3, reactions: [{ reaction: '🎉', count: 1, accounts: ['bob'] }], edited: true, deleted: false, text: 'new', pinned: true, file: null });
  assert.equal(m.text, 'new');
  assert.equal(m.edited, true);
  assert.equal(m.replyCount, 3);
  assert.equal(m.pinned, true);
  assert.equal(m.reactions[0].reaction, '🎉');

  // Unedited tag info does not replace the text; full objects do.
  const n = makeMessage({ msgid: 'dsc2', text: 'irc text' });
  applyInfo(n, { text: 'other', edited: false });
  assert.equal(n.text, 'irc text');
  applyInfo(n, { text: 'full' }, { fullText: true });
  assert.equal(n.text, 'full');
  const act = makeMessage({ msgid: 'dsc3', kind: 'action', text: 'waves' });
  applyInfo(act, { text: '\u0001ACTION bows\u0001' }, { fullText: true });
  assert.equal(act.text, 'bows');

  // A missing file link right after an upload keeps what we know.
  const file = { id: 'f1' };
  const up = makeMessage({ msgid: 'dsc4', fileId: 'f1', file });
  applyInfo(up, { file: null });
  assert.equal(up.file, file);
  const plain = makeMessage({ msgid: 'dsc5', file: { id: 'z' } });
  applyInfo(plain, { file: null });
  assert.equal(plain.file, null);
  applyInfo(plain, { file: { id: 'f9' } });
  assert.equal(plain.fileId, 'f9');

  // Deleted clears everything.
  applyInfo(m, { deleted: true, text: 'ignored' });
  assert.equal(m.text, '');
  assert.equal(m.pinned, false);
  assert.deepEqual(m.reactions, []);
  assert.equal(m.file, null);
});

test('mergeApiMessages adds new messages and updates known ones', () => {
  const log = createLog();
  addMessage(log, { msgid: 'dsc1', author: 'bob', text: 'hi', time: Date.parse('2026-12-28T10:00:00Z') });
  const added = mergeApiMessages(log, [apiMsg('dsc1', 'bob', 'hi (edited)', { edited: true }), apiMsg('dsc2', 'alice', 'yo'), null, { nope: 1 }]);
  assert.equal(added, 1);
  assert.equal(log.byMsgid.get('dsc1').text, 'hi (edited)');
  assert.equal(log.byMsgid.get('dsc1').edited, true);
  assert.equal(mergeApiMessages(log, undefined), 0);

  // Detached messages stay out of the timeline and paging until history reaches them.
  mergeApiMessages(log, [apiMsg('dsc0', 'carol', 'old', { ts: '2026-01-01T00:00:00Z' })], { detached: true });
  assert.equal(log.items[0].msgid, 'dsc0');
  assert.equal(oldestSelector(log), 'msgid=dsc1');
  assert.equal(oldestMsgid(log), 'dsc1');
  assert.deepEqual(timelineItems(log).map((m) => m.msgid), ['dsc1', 'dsc2']);
  const r = addMessage(log, { msgid: 'dsc0', author: 'carol', text: 'old', time: 0 });
  assert.equal(r.added, false);
  assert.equal(r.msg.detached, false);
  assert.equal(oldestMsgid(log), 'dsc0');
  // A history copy learns it is a reply.
  addMessage(log, { msgid: 'dsc0', replyTo: 'dsc9' });
  assert.equal(log.byMsgid.get('dsc0').replyTo, 'dsc9');
  assert.equal(oldestMsgid(createLog()), null);
});

test('threads: roots, replies, and the timeline', () => {
  const log = createLog();
  addMessage(log, { msgid: 'r', author: 'alice', text: 'root', time: 1 });
  addMessage(log, { msgid: 'a', author: 'bob', text: 'reply', time: 2, replyTo: 'r' });
  addMessage(log, { msgid: 'b', author: 'carol', text: 'top', time: 3 });
  assert.equal(resolveRoot(log, 'a'), 'r', 'a reply to a reply joins the root');
  assert.equal(resolveRoot(log, 'r'), 'r');
  assert.equal(resolveRoot(log, 'zz'), 'zz');
  assert.deepEqual(timelineItems(log).map((m) => m.msgid), ['r', 'b']);
  assert.deepEqual(timelineItems(log, { threads: false }).map((m) => m.msgid), ['r', 'a', 'b']);
  assert.deepEqual(threadItems(log, 'r').map((m) => m.msgid), ['a']);
});

test('reactions are idempotent per account', () => {
  const m = makeMessage({ msgid: 'x' });
  assert.equal(addReaction(m, '👍', 'alice'), true);
  assert.equal(addReaction(m, '👍', 'Alice'), false);
  assert.equal(addReaction(m, '👍', 'bob'), true);
  assert.equal(addReaction(m, '', 'bob'), false);
  assert.equal(addReaction(m, '🎉', null), false);
  assert.deepEqual(m.reactions, [{ reaction: '👍', count: 2, accounts: ['alice', 'bob'] }]);
  assert.equal(hasReacted(m, '👍', 'ALICE'), true);
  assert.equal(hasReacted(m, '🎉', 'alice'), false);
  assert.equal(removeReaction(m, '🎉', 'alice'), false);
  assert.equal(removeReaction(m, '👍', 'carol'), false);
  assert.equal(removeReaction(m, '👍', 'alice'), true);
  assert.equal(m.reactions[0].count, 1);
  assert.equal(removeReaction(m, '👍', 'bob'), true);
  assert.deepEqual(m.reactions, []);
  m.deleted = true;
  assert.equal(addReaction(m, '👍', 'alice'), false);
});

test('only the author edits or deletes', () => {
  const log = createLog();
  addMessage(log, { msgid: 'm1', author: 'bob', account: 'bob', text: 'typo', time: 1 });
  addMessage(log, { msgid: 'm2', author: 'bob', text: 'no account', time: 2 });
  addMessage(log, { msgid: 'm3', author: 'bob', kind: 'action', text: 'waves', time: 3 });
  assert.equal(isAuthor(log.byMsgid.get('m1'), { account: 'BOB', nick: 'x' }), true);
  assert.equal(isAuthor(log.byMsgid.get('m1'), { account: 'mallory', nick: 'bob' }), false);
  assert.equal(isAuthor(log.byMsgid.get('m1'), { nick: 'bob' }), true, 'no account tag: nick');
  assert.equal(isAuthor(log.byMsgid.get('m2'), { account: 'bob' }), true);
  assert.equal(isAuthor(null, { nick: 'bob' }), false);
  assert.equal(isAuthor(makeMessage({ kind: 'system', author: 'bob' }), { nick: 'bob' }), false);
  assert.equal(isAuthor(log.byMsgid.get('m1')), false);

  assert.equal(applyEdit(log, 'm1', 'fixed', { account: 'mallory', nick: 'mallory' }), null);
  assert.equal(applyEdit(log, 'nope', 'x', { account: 'bob' }), null);
  const e = applyEdit(log, 'm1', 'fixed', { account: 'bob', nick: 'bob' });
  assert.equal(e.text, 'fixed');
  assert.equal(e.edited, true);
  assert.equal(applyEdit(log, 'm3', '\u0001ACTION bows\u0001', { nick: 'bob' }).text, 'bows');

  assert.equal(applyDelete(log, 'm1', { account: 'alice', nick: 'alice' }), null);
  const d = applyDelete(log, 'm1', { account: 'bob', nick: 'bob' });
  assert.equal(d.deleted, true);
  assert.equal(d.text, '');
  assert.equal(applyDelete(log, 'm1', { account: 'bob' }), null, 'already deleted');
  assert.equal(applyEdit(log, 'm1', 'zombie', { account: 'bob' }), null);
});

test('the unread divider starts at the first unread message', () => {
  const items = [
    makeMessage({ msgid: 'a', author: 'bob' }),
    makeMessage({ msgid: 'b', author: 'me' }),
    makeMessage({ msgid: 'c', author: 'bob' }),
    makeMessage({ kind: 'system', text: 'x' }),
    makeMessage({ msgid: 'd', author: 'carol' }),
  ];
  assert.equal(dividerBefore(items, null, 'me'), null);
  assert.equal(dividerBefore(items, { lastRead: 'a', count: 0 }, 'me'), null);
  assert.equal(dividerBefore(items, { lastRead: 'a', count: 2 }, 'me'), items[2].id, 'skips our own message');
  assert.equal(dividerBefore(items, { lastRead: 'd', count: 1 }, 'me'), null);
  // last_read not loaded: count back from the newest.
  assert.equal(dividerBefore(items, { lastRead: 'zz', count: 2 }, 'me'), items[2].id);
  assert.equal(dividerBefore(items, { lastRead: null, count: 9 }, 'me'), items[0].id);
});

test('conversation labels', () => {
  assert.equal(convLabel({ type: 'channel', name: '#Lab' }), '#lab');
  assert.equal(convLabel({ type: 'dm', name: 'Bob' }), '@bob');
  assert.deepEqual(parseConvLabel('#Lab'), { type: 'channel', name: '#Lab', key: '#lab' });
  assert.deepEqual(parseConvLabel('@Bob'), { type: 'dm', name: 'Bob', key: 'bob' });
  assert.equal(parseConvLabel('x'), null);
  assert.equal(parseConvLabel('bob'), null);
  assert.equal(parseConvLabel(null), null);
});

test('group DMs: names, people, and labels', () => {
  assert.equal(isGroupDmName('#gdm-0000000000aa'), true);
  assert.equal(isGroupDmName('#GDM-0000000000AA'), true);
  assert.equal(isGroupDmName('#gdmx'), false);
  assert.equal(isGroupDmName('#general'), false);
  assert.equal(isGroupDmName(null), false);

  const g = { conv: '#gdm-1', display_name: null, members: ['alice', 'Carol', 'bob'] };
  assert.deepEqual(groupDmPeople(g, ['carol', 'Dave', 'alice'], ['alice', 'alice']), ['bob', 'Carol', 'Dave']);
  assert.deepEqual(groupDmInfo(g, [], ['alice']), { label: 'bob, Carol', people: ['bob', 'Carol'], count: 3, named: false });
  assert.deepEqual(groupDmInfo({ ...g, display_name: ' Crew ' }, [], ['alice']).label, 'Crew');
  assert.deepEqual(groupDmInfo({ ...g, display_name: '  ' }, [], ['alice']).named, false);
  assert.deepEqual(groupDmInfo(null, [], ['alice']), { label: GROUP_DM_FALLBACK, people: [], count: 1, named: false });
  assert.deepEqual(groupDmInfo(null).label, GROUP_DM_FALLBACK);
});
