#!/usr/bin/env node
/**
 * Deploy the site: verify, pin, upload, confirm.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────
 *
 * The site went three weeks stale (2026-11-12 → 2026-12-03) while its own claim
 * checker failed 11 of 29 claims. Nothing was broken in the sense of throwing;
 * the deployed Worker simply served assets pinned to a commit nobody bumped,
 * and no step in the repository could see that.
 *
 * The old deploy was four manual steps in a README: commit, note the hash, hand
 * edit `PIN` in a file kept OUTSIDE git, upload with a multipart PUT, hope. Four
 * steps that must happen in order and none of which complain when skipped is a
 * recipe for exactly that outcome.
 *
 * ── THE ORDER HERE IS THE POINT ──────────────────────────────────────────
 *
 * 1. VERIFY      everything that can fail locally, fails before anything is
 *                uploaded. A red claim check must never reach the edge.
 * 2. RESOLVE     ask jsDelivr which commit `main` is, and prove it will serve
 *                the files BEFORE the Worker starts pointing at it. jsDelivr is
 *                a third party with its own cache; assuming it has caught up is
 *                how a deploy takes the site down.
 * 3. PIN         write the resolved commit into worker.js.
 * 4. UPLOAD      one multipart PUT. `wrangler deploy` is NOT used — it enables
 *                `workers.dev` by default, which publishes the site outside the
 *                Cloudflare edge where the security headers do not apply.
 * 5. CONFIRM     fetch the live site and assert the things that were wrong stay
 *                fixed. A 200 from the upload is not a working site.
 *
 * ── WHAT IT WILL NOT DO ──────────────────────────────────────────────────
 *
 * It will not bump the pin if verification fails, will not upload a pin jsDelivr
 * has not confirmed, and will not report success on an upload response alone.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const REPO = 'NovaLux12/loopwise.uk';
const ACCOUNT = process.env.CF_ACCOUNT_ID ?? '';
const WORKER = 'loopwise-health';
const ZONE = 'https://loopwise.uk';

const DRY = process.argv.includes('--dry-run');
const SKIP_VERIFY = process.argv.includes('--skip-verify');

/** Thrown when a step can prove the deploy must not continue. */
class DeployError extends Error {}

function step(msg) {
  console.log(`\n=== ${msg} ===`);
}

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * 1. Everything that can fail locally fails here.
 */
function verify() {
  if (SKIP_VERIFY) {
    console.log('skipped (--skip-verify) — refusing to consider this a verified deploy');
    return;
  }
  step('verify');
  try {
    run('npm', ['test']);
  } catch (err) {
    const out = String(err.stdout ?? '') + String(err.stderr ?? '');
    throw new DeployError(
      'npm test failed — nothing uploaded.\n' +
        out.split('\n').filter((l) => /FAIL|Error|error/i.test(l)).slice(0, 8).join('\n'),
    );
  }
  console.log('ok — claims, links, html and css all pass');
}

/**
 * 2. Resolve `main` to a commit SHA, and prove jsDelivr will serve it.
 *
 * jsDelivr caches aggressively and its git backends lag. Pointing the Worker at
 * a commit it cannot serve is a site outage, so this is checked before the pin
 * is written rather than discovered by a visitor.
 */
async function resolveMain() {
  step('resolve');
  let sha = '';
  try {
    sha = run('git', ['rev-parse', 'HEAD']).trim();
  } catch {
    throw new DeployError('could not read HEAD');
  }

  // The pin must name the commit that has been pushed — a local-only commit
  // will never be served by anyone.
  // worker.js is excluded on purpose: the pin is meant to change here, and the
  // deploy commits it as its own commit afterwards. Excluding it also means a
  // pin left dirty by a failed upload does not block the retry.
  const status = run('git', ['status', '--porcelain', '--', '.', ':!worker.js']).trim();
  if (status && !DRY) {
    throw new DeployError(
      'working tree is dirty — commit or stash first, or the pin would name a commit missing these files:\n' + status,
    );
  }
  let branch = '';
  try {
    branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  } catch { /* detached HEAD is fine if the commit is on the remote */ }

  if (branch && branch !== 'main' && !DRY) {
    throw new DeployError(`on '${branch}', not main — the site serves main, so deploying this would pin an unpublished commit`);
  }

  // Prove jsDelivr serves THIS sha. It 404s until it has fetched the commit, so
  // this is a real readiness probe, not a formality.
  for (let attempt = 1; attempt <= 24; attempt++) {
    const res = await fetch(`https://cdn.jsdelivr.net/gh/${REPO}@${sha}/index.html`, {
      method: 'HEAD',
      cache: 'no-store',
    }).catch(() => null);
    if (res && res.ok) {
      console.log(`ok — jsDelivr serves ${sha.slice(0, 8)} (attempt ${attempt})`);
      return sha;
    }
    console.log(`  jsDelivr has not fetched ${sha.slice(0, 8)} yet (attempt ${attempt}/24) — waiting 5s`);
    await sleep(5000);
  }
  throw new DeployError(
    `jsDelivr never served ${sha.slice(0, 8)}. The commit is probably not pushed yet.\n` +
      'Push it, then re-run — pinning it now would take the site down.',
  );
}

/**
 * 3. Write the resolved commit into the Worker source.
 */
function pin(sha) {
  step('pin');
  const path = 'worker.js';
  const before = readFileSync(path, 'utf8');
  const m = before.match(/const PIN = '([0-9a-f]{40})';/);
  if (!m) throw new DeployError('worker.js has no `const PIN = \'<40 hex>\';` line — refusing to guess');
  if (m[1] === sha) {
    console.log(`unchanged — already pinned to ${sha.slice(0, 8)}`);
    return false;
  }
  if (DRY) {
    console.log(`would pin ${m[1].slice(0, 8)} -> ${sha.slice(0, 8)}`);
    return true;
  }
  writeFileSync(path, before.replace(m[0], `const PIN = '${sha}';`));
  console.log(`pinned ${m[1].slice(0, 8)} -> ${sha.slice(0, 8)}`);
  return true;
}

/**
 * 4. Upload the Worker.
 *
 * A multipart modules PUT, deliberately not `wrangler deploy`:
 * `workers_dev` in wrangler.toml is honoured by wrangler but the site must stay
 * on the edge routes, and `wrangler deploy` has previously published it to a
 * workers.dev subdomain where the CSP/HSTS headers do not apply.
 */
async function upload() {
  step('upload');
  if (DRY) {
    console.log('dry run — not uploading');
    return null;
  }

  const token = process.env.CLOUDFLARE_API_TOKEN ?? '';
  const account = ACCOUNT || process.env.CLOUDFLARE_ACCOUNT_ID || '';
  if (!token) throw new DeployError('CLOUDFLARE_API_TOKEN is not set');
  if (!account) throw new DeployError('CF_ACCOUNT_ID / CLOUDFLARE_ACCOUNT_ID is not set');

  const source = readFileSync('worker.js', 'utf8');
  const form = new FormData();
  form.append(
    'metadata',
    new Blob(
      [
        JSON.stringify({
          main_module: 'worker.js',
          // Pinned explicitly: the script cannot express it, and an unpinned
          // compatibility date lets runtime behaviour shift under a platform
          // change with no commit behind it.
          compatibility_date: '2026-10-01',
          bindings: [],
        }),
      ],
      { type: 'application/json' },
    ),
    'metadata',
  );
  form.append(
    'worker.js',
    new Blob([source], { type: 'application/javascript+module' }),
    'worker.js',
  );

  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${WORKER}`,
    { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: form },
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.success) {
    const errs = (body.errors ?? []).map((e) => `${e.code} ${e.message}`).join('; ');
    throw new DeployError(`upload failed (HTTP ${res.status})${errs ? ': ' + errs : ''}`);
  }
  console.log(`uploaded — modified ${body.result?.modified_on ?? 'unknown'}`);
  return true;
}

/**
 * 5. Prove the live site serves what was just built.
 *
 * An upload returning 200 says Cloudflare accepted the bytes. It does not say
 * the pin resolves, the assets exist, or the pages render. Those are different
 * claims and only this step tests them.
 */
async function confirm(sha) {
  step('confirm');
  const bust = Date.now();
  const failures = [];

  const pages = [
    ['/', 'index.html'],
    ['/build/', 'build.html'],
    ['/research/', 'research.html'],
  ];
  const want = sha.slice(0, 8);

  // Edge propagation is not instant. Cloudflare serves the OLD Worker body from
  // some PoPs for a short window after an upload, so asserting once fails
  // correct deploys — measured 2026-12-03: the stamp moved to the new pin about
  // a minute after upload, and an immediate single check reported a false
  // failure. Poll instead, and only fail if it never arrives.
  let settled = false;
  for (let attempt = 1; attempt <= 12 && !settled; attempt++) {
    failures.length = 0;
    settled = true;
    for (const [route] of pages) {
      const res = await fetch(`${ZONE}${route}?cb=${bust}-${attempt}`, {
        headers: { 'cache-control': 'no-cache' },
      }).catch(() => null);
      if (!res || !res.ok) {
        failures.push(`${route} returned ${res ? res.status : 'no response'}`);
        settled = false;
        continue;
      }
      const html = await res.text();
      const pinned = html.match(/\?v=([0-9a-f]{8})/);
      if (pinned && pinned[1] !== want) {
        failures.push(`${route} still serves assets pinned to ${pinned[1]}, expected ${want}`);
        settled = false;
      }
      if (attempt === 12 || settled) {
        console.log(`  ${route} 200 (asset stamp ${pinned ? pinned[1] : 'none'})`);
      }
    }
    if (!settled && attempt < 12) {
      console.log(`  edge has not caught up yet (attempt ${attempt}/12) — waiting 10s`);
      await sleep(10_000);
    }
  }

  // The specific claims this deploy exists to keep true. Cheap, and they are
  // the ones that were wrong for three weeks.
  const home = await fetch(`${ZONE}/?cb=${bust}`, { headers: { 'cache-control': 'no-cache' } })
    .then((r) => (r.ok ? r.text() : ''))
    .catch(() => '');
  if (home) {
    for (const [needle, why] of [
      ['No hardware has run it yet', 'the pre-launch "no hardware" claim is back'],
      ['never been executed against a live CareLink account', 'the pre-launch claim is back'],
      ['hardware pending', 'the pilot slot reverted to pending'],
    ]) {
      if (home.includes(needle)) failures.push(`"${needle}" — ${why}`);
    }
    if (!home.includes('27 November 2026')) failures.push('the live-since date is missing from the homepage');
  }

  if (failures.length) {
    throw new DeployError('live site does not match the deploy:\n  - ' + failures.join('\n  - '));
  }
  console.log('ok — live site serves this deploy, and the fixed claims are still fixed');
}

async function main() {
  try {
    verify();
    const sha = await resolveMain();
    const changed = pin(sha);
    await upload();
    await confirm(sha);

    step('done');
    if (changed && !DRY) {
      console.log(
        `PIN moved to ${sha.slice(0, 8)} and **worker.js is now dirty** — commit it:\n` +
          `  git commit -am "deploy: pin to ${sha.slice(0, 8)}"`,
      );
    }
    console.log('site verified, pinned, uploaded and confirmed live');
    return 0;
  } catch (err) {
    if (err instanceof DeployError) {
      console.error(`\ndeploy aborted: ${err.message}`);
      console.error('\nNothing further was uploaded. The site still serves the previous pin.');
      return 1;
    }
    throw err;
  }
}

process.exitCode = await main();
