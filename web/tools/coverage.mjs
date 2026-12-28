#!/usr/bin/env node
// Run the unit/integration tests with Node's built-in coverage and enforce a
// line-coverage floor on public/js/core/. Every .js file under core counts:
// a file no test loads is reported as 0%.
//
//   node tools/coverage.mjs            # threshold 90
//   COVERAGE_MIN=95 node tools/coverage.mjs

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const coreDir = join(root, 'public', 'js', 'core');
const threshold = Number(process.env.COVERAGE_MIN || 90);
const outDir = join(root, 'coverage');
const lcovPath = join(outDir, 'lcov.info');

function listFiles(dir, pred) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p, pred));
    else if (pred(p)) out.push(p);
  }
  return out;
}

function toPath(sf) {
  if (sf.startsWith('file://')) return fileURLToPath(sf);
  return resolve(root, sf);
}

/** Parse lcov into Map(absPath -> Map(line -> hits)). Repeated records merge. */
function parseLcov(text) {
  const files = new Map();
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      const p = toPath(line.slice(3));
      cur = files.get(p) || new Map();
      files.set(p, cur);
    } else if (line.startsWith('DA:') && cur) {
      const [ln, hits] = line.slice(3).split(',');
      const n = Number(ln);
      cur.set(n, Math.max(cur.get(n) || 0, Number(hits) || 0));
    } else if (line === 'end_of_record') {
      cur = null;
    }
  }
  return files;
}

function countableLines(file) {
  // For files with no coverage data at all: every non-blank line is uncovered.
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '').length;
}

const tests = listFiles(join(root, 'tests'), (p) => p.endsWith('.test.mjs')).map((p) => relative(root, p));
if (!tests.length) {
  console.error('no tests found under tests/');
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
if (existsSync(lcovPath)) rmSync(lcovPath);

const args = [
  '--test',
  '--experimental-test-coverage',
  '--test-reporter=spec',
  '--test-reporter-destination=stdout',
  '--test-reporter=lcov',
  `--test-reporter-destination=${lcovPath}`,
  ...tests,
];
const run = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
if (run.status !== 0) {
  console.error(`\ntests failed (exit ${run.status ?? run.signal})`);
  process.exit(run.status || 1);
}
if (!existsSync(lcovPath)) {
  console.error(`coverage report missing: ${lcovPath} (Node ${process.version} needs the lcov reporter)`);
  process.exit(1);
}

const data = parseLcov(readFileSync(lcovPath, 'utf8'));
const coreFiles = listFiles(coreDir, (p) => p.endsWith('.js'));
let found = 0;
let hit = 0;
const rows = [];
for (const file of coreFiles) {
  const lines = data.get(resolve(file));
  let f;
  let h;
  if (lines && lines.size) {
    f = lines.size;
    h = [...lines.values()].filter((n) => n > 0).length;
  } else {
    f = countableLines(file);
    h = 0;
  }
  found += f;
  hit += h;
  rows.push([relative(root, file), f ? (100 * h) / f : 100, h, f]);
}

const pct = found ? (100 * hit) / found : 0;
console.log('\nLine coverage for public/js/core/');
for (const [name, p, h, f] of rows) {
  console.log(`  ${p.toFixed(1).padStart(6)}%  ${String(h).padStart(5)}/${String(f).padEnd(5)} ${name}`);
}
console.log(`  ${'-'.repeat(40)}`);
console.log(`  ${pct.toFixed(2).padStart(6)}%  total (${hit}/${found} lines, threshold ${threshold}%)`);

if (pct < threshold) {
  console.error(`\ncoverage ${pct.toFixed(2)}% is below ${threshold}%`);
  process.exit(1);
}
