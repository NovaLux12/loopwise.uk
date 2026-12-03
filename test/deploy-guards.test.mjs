// The deploy script's guards, tested as source assertions.
//
// These are deliberately structural rather than behavioural: running the script
// for real uploads to a live Worker and needs a Cloudflare token, so it cannot be
// exercised on every commit. What CAN be checked is that the ORDERING still
// holds — that verification precedes the pin write, and the pin write precedes
// the upload.
//
// That ordering is the entire safety property, and it is invisible to every
// other test. The deployed site sat three weeks stale because nothing checked
// the deployed state; this file exists so the same drift cannot come back by
// someone reordering four lines.
//
// No test framework: `node --test` is built in, and one file does not justify a
// dependency.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const HERE = new URL('.', import.meta.url);
const SRC = readFileSync(new URL('../scripts/deploy.mjs', HERE), 'utf8');
const at = (needle) => SRC.indexOf(needle);

test('verifies before it pins, and pins before it uploads', () => {
  const order = ['verify();', 'const sha = await resolveMain();', 'const changed = pin(sha);', 'await upload();', 'await confirm(sha);'];
  const positions = order.map(at);

  for (const [i, p] of positions.entries()) {
    assert.ok(p > -1, `missing step: ${order[i]}`);
  }
  for (let i = 1; i < positions.length; i++) {
    assert.ok(
      positions[i - 1] < positions[i],
      `${order[i - 1]} must come before ${order[i]} — the order is the safety property`,
    );
  }
});

test('throws before uploading when npm test fails', () => {
  const block = SRC.slice(at('function verify()'), at('async function resolveMain'));
  assert.ok(block.includes("run('npm', ['test'])"));
  assert.ok(block.includes('throw new DeployError'));
  assert.ok(block.includes('nothing uploaded'));
});

test('refuses to pin a commit jsDelivr cannot serve', () => {
  const block = SRC.slice(at('async function resolveMain'), at('function pin('));
  assert.ok(block.includes('cdn.jsdelivr.net'));
  assert.ok(block.includes('throw new DeployError'));
  assert.match(block, /take the site down/);
});

test('refuses to pin from a dirty tree or a non-main branch', () => {
  const block = SRC.slice(at('async function resolveMain'), at('function pin('));
  assert.ok(block.includes("run('git', ['status', '--porcelain'])"));
  assert.ok(block.includes("branch !== 'main'"));
});

test('does not treat an upload response as a working site', () => {
  assert.ok(SRC.includes('async function confirm'));
  assert.match(SRC, /asset stamp/);
  assert.match(SRC, /No hardware has run it yet/);
});

test('pins the Cloudflare compatibility date rather than inheriting one', () => {
  assert.match(SRC, /compatibility_date: '\d{4}-\d{2}-\d{2}'/);
});

test('uploads with a multipart PUT, never wrangler deploy', () => {
  assert.match(SRC, /method: 'PUT'/);
  // Comments legitimately explain why wrangler is avoided, so look for an
  // INVOCATION rather than the phrase.
  assert.ok(!/(^|\s)(npx\s+)?wrangler\s+deploy/.test(SRC.replace(/^\s*\/\/.*$/gm, '')));
});

test('worker.js is tracked, not gitignored', () => {
  const ignored = readFileSync(new URL('../.gitignore', HERE), 'utf8');
  const lines = ignored
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  assert.ok(
    !lines.includes('worker.js'),
    'worker.js must stay tracked — excluding it is what allowed three weeks of drift',
  );
});

test('worker.js carries a 40-hex pin', () => {
  const worker = readFileSync(new URL('../worker.js', HERE), 'utf8');
  assert.match(worker, /const PIN = '[0-9a-f]{40}';/);
});
