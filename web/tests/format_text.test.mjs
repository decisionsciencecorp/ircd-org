// Unit: Slack-style message formatting parser, XSS literal text, IRC flatten.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeBlocksForIrc,
  hasBlockMarkup,
  LINE_SEP,
  parseFormatted,
  parseInlines,
} from '../public/js/core/format_text.js';
import { outgoingMessages } from '../public/js/core/text.js';

function types(nodes) {
  return nodes.map((n) => n.type);
}

test('plain text stays a paragraph of text tokens', () => {
  assert.deepEqual(parseFormatted('hello'), [{ type: 'p', text: 'hello' }]);
  assert.deepEqual(parseInlines('hello'), [{ type: 'text', text: 'hello' }]);
});

test('bold italic strike and inline code', () => {
  assert.deepEqual(types(parseInlines('*bold*')), ['bold']);
  assert.equal(parseInlines('*bold*')[0].children[0].text, 'bold');
  assert.deepEqual(types(parseInlines('**bold**')), ['bold']);
  assert.deepEqual(types(parseInlines('_italic_')), ['italic']);
  assert.deepEqual(types(parseInlines('~strike~')), ['strike']);
  assert.deepEqual(parseInlines('use `code` here'), [
    { type: 'text', text: 'use ' },
    { type: 'code', text: 'code' },
    { type: 'text', text: ' here' },
  ]);
});

test('formatting is not parsed inside inline code', () => {
  const nodes = parseInlines('`*not bold*` and *yes*');
  assert.equal(nodes[0].type, 'code');
  assert.equal(nodes[0].text, '*not bold*');
  assert.equal(nodes[2].type, 'bold');
});

test('mentions stay inside text leaves so the renderer can tokenize them', () => {
  const nodes = parseInlines('hi @alice see https://x.test');
  assert.equal(nodes[0].type, 'text');
  assert.match(nodes[0].text, /@alice/);
  assert.match(nodes[0].text, /https:\/\/x\.test/);
});

test('mentions inside code are literal code leaves', () => {
  assert.deepEqual(parseInlines('`@alice`'), [{ type: 'code', text: '@alice' }]);
});

test('XSS fixture is literal text, never markup', () => {
  const xss = '<img src=x onerror=alert(1)>';
  assert.deepEqual(parseFormatted(xss), [{ type: 'p', text: xss }]);
  assert.deepEqual(parseInlines(xss), [{ type: 'text', text: xss }]);
  const inCode = parseInlines('`' + xss + '`');
  assert.deepEqual(inCode, [{ type: 'code', text: xss }]);
});

test('fenced code, quotes, and lists become blocks', () => {
  const src = 'intro\n```\n*not bold*\nline2\n```\n> quoted @bob\n- one\n- two\n1. first\n2. second';
  const blocks = parseFormatted(src);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['p', 'pre', 'quote', 'ul', 'ol'],
  );
  assert.equal(blocks[1].text, '*not bold*\nline2');
  assert.equal(blocks[2].text, 'quoted @bob');
  assert.deepEqual(blocks[3].items, ['one', 'two']);
  assert.deepEqual(blocks[4].items, ['first', 'second']);
});

test('unclosed markers stay literal', () => {
  assert.deepEqual(parseInlines('*open'), [{ type: 'text', text: '*open' }]);
  assert.deepEqual(parseInlines('`open'), [{ type: 'text', text: '`open' }]);
  assert.deepEqual(parseInlines('_snake_case_id'), [{ type: 'text', text: '_snake_case_id' }]);
});

test('encoded line breaks round-trip through parseFormatted', () => {
  const wired = `\`\`\`${LINE_SEP}code${LINE_SEP}\`\`\``;
  const blocks = parseFormatted(wired);
  assert.equal(blocks[0].type, 'pre');
  assert.equal(blocks[0].text, 'code');
});

test('hasBlockMarkup and encodeBlocksForIrc keep fences on one IRC payload', () => {
  assert.equal(hasBlockMarkup('plain\nlines'), false);
  assert.equal(hasBlockMarkup('```\ncode\n```'), true);
  assert.equal(hasBlockMarkup('> quote'), true);
  assert.equal(hasBlockMarkup('- item'), true);
  assert.equal(hasBlockMarkup('1. item'), true);
  const encoded = encodeBlocksForIrc('```\ncode\n```');
  assert.equal(encoded.includes('\n'), false);
  assert.ok(encoded.includes(LINE_SEP));
  const parts = outgoingMessages('```\nline one\nline two\n```', 400);
  assert.equal(parts.length, 1);
  assert.equal(parseFormatted(parts[0])[0].text, 'line one\nline two');
  const long = '```\n' + 'word '.repeat(80) + '\n```';
  const split = outgoingMessages(long, 80);
  assert.ok(split.length > 1);
  for (const p of split) assert.ok(p.length > 0);
});

test('empty and unclosed fence still produce a pre block', () => {
  assert.deepEqual(parseFormatted(''), []);
  const open = parseFormatted('```\nstill code');
  assert.equal(open[0].type, 'pre');
  assert.equal(open[0].text, 'still code');
});
