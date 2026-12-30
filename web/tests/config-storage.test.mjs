import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BRAND, credentialsAllowed, DEFAULT_CONFIG, isBrandName, pageTitle, normalizeConfig, resolveIrcUrl } from '../public/js/core/config.js';
import { createChannelMemory, memoryStorage } from '../public/js/core/storage.js';

test('normalizeConfig fills defaults and sanitizes', () => {
  assert.deepEqual(normalizeConfig(null), {
    workspace: DEFAULT_CONFIG.workspace,
    ircUrl: '/irc',
    apiUrl: '/api',
    defaultChannels: ['#general'],
    allowInsecure: false,
    apiEnabled: false,
    sendLimit: 24,
  });
  assert.equal(normalizeConfig({ sendLimit: 100 }).sendLimit, 100);
  assert.equal(normalizeConfig({ sendLimit: 2 }).sendLimit, 24);
  assert.equal(normalizeConfig({ sendLimit: '100' }).sendLimit, 24);
  const c = normalizeConfig({
    workspace: '  Toight ',
    ircUrl: 'wss://irc.example/irc',
    defaultChannels: ['general', '#General', '#ops', '', 42],
    allowInsecure: 'true',
  });
  assert.equal(c.workspace, 'Toight');
  assert.equal(c.ircUrl, 'wss://irc.example/irc');
  assert.deepEqual(c.defaultChannels, ['#general', '#General', '#ops', '#42']);
  assert.equal(c.allowInsecure, false, 'only boolean true enables insecure');
  assert.equal(normalizeConfig({ allowInsecure: true }).allowInsecure, true);
  assert.deepEqual(normalizeConfig({ defaultChannels: 'nope' }).defaultChannels, ['#general']);
  assert.equal(normalizeConfig({ apiEnabled: true }).apiEnabled, true);
  assert.equal(normalizeConfig({ apiEnabled: 'yes' }).apiEnabled, false, 'only boolean true');
});

test('resolveIrcUrl follows the page scheme', () => {
  assert.equal(resolveIrcUrl('/irc', { protocol: 'https:', host: 'chat.test' }), 'wss://chat.test/irc');
  assert.equal(resolveIrcUrl('/irc', { protocol: 'http:', host: '127.0.0.1:8080' }), 'ws://127.0.0.1:8080/irc');
  assert.equal(resolveIrcUrl('https://other.test/x#frag', { protocol: 'https:', host: 'chat.test' }), 'wss://other.test/x');
  assert.equal(resolveIrcUrl('wss://irc.test/', { protocol: 'http:', host: 'chat.test' }), 'wss://irc.test/');
  // An explicit ws: URL to the same host on an https page is upgraded.
  assert.equal(resolveIrcUrl('ws://chat.test/irc', { protocol: 'https:', host: 'chat.test' }), 'wss://chat.test/irc');
  assert.equal(resolveIrcUrl('ws://other.test/irc', { protocol: 'https:', host: 'chat.test' }), 'ws://other.test/irc');
  assert.throws(() => resolveIrcUrl('ftp://x.test/', { protocol: 'https:', host: 'chat.test' }));
});

test('credentials only over wss unless allowInsecure', () => {
  assert.equal(credentialsAllowed('wss://x/irc', false), true);
  assert.equal(credentialsAllowed('ws://x/irc', false), false);
  assert.equal(credentialsAllowed('ws://x/irc', undefined), false);
  assert.equal(credentialsAllowed('ws://x/irc', true), true);
});

test('channel memory is per account and never stores secrets', () => {
  const store = memoryStorage();
  const mem = createChannelMemory(store);
  mem.add('Alice', '#a');
  mem.add('alice', '#A'); // same channel, same account (casefolded)
  mem.add('alice', '#b');
  mem.add('bob', '#c');
  assert.deepEqual(mem.load('ALICE'), ['#a', '#b']);
  assert.deepEqual(mem.load('bob'), ['#c']);
  mem.remove('alice', '#A');
  assert.deepEqual(mem.load('alice'), ['#b']);
  for (const k of store.keys()) {
    assert.doesNotMatch(k, /pass/i);
    assert.doesNotMatch(store.getItem(k), /pass/i);
  }
  assert.equal(store.size, 2);
  store.removeItem(store.keys()[0]);
  assert.equal(store.size, 1);
});

test('channel memory tolerates missing or broken storage', () => {
  const none = createChannelMemory(null);
  none.add('a', '#x');
  assert.deepEqual(none.load('a'), []);
  const store = memoryStorage();
  store.setItem('toight:v1:channels:a', '{broken');
  const mem = createChannelMemory(store);
  assert.deepEqual(mem.load('a'), []);
  store.setItem('toight:v1:channels:a', JSON.stringify(['#ok', 'bad', 3]));
  assert.deepEqual(mem.load('a'), ['#ok']);
  store.setItem('toight:v1:channels:a', JSON.stringify({ not: 'a list' }));
  assert.deepEqual(mem.load('a'), []);
  const throwing = {
    getItem: () => null,
    setItem: () => {
      throw new Error('quota');
    },
  };
  createChannelMemory(throwing).add('a', '#x');
  assert.deepEqual(createChannelMemory(store).load(''), []);
});

test('pageTitle carries the Toight brand', () => {
  assert.equal(DEFAULT_CONFIG.workspace, BRAND);
  assert.equal(isBrandName('toight'), true);
  assert.equal(isBrandName('Acme'), false);
  assert.equal(pageTitle('Toight'), 'Toight');
  assert.equal(pageTitle('Acme'), 'Acme · Toight');
  assert.equal(pageTitle('Acme', true), '● Acme · Toight');
});
