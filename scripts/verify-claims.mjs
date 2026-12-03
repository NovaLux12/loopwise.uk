#!/usr/bin/env node
/**
 * verify-claims.mjs — fail CI when a published claim stops being true.
 *
 * The site states numbers and names as facts. This script re-checks every
 * entry in claims.json against the live GitHub API and exits non-zero on
 * drift. The point is that a stale claim should break the build instead of
 * quietly rotting on a page until someone notices.
 *
 *   node scripts/verify-claims.mjs            # verify, human-readable
 *   node scripts/verify-claims.mjs --json     # machine-readable, for CI
 *
 * Set GITHUB_TOKEN (or GH_TOKEN) to raise the API rate limit from 60/h.
 * The script is read-only: it never writes to GitHub and never mutates the repo.
 */

import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const AS_JSON = process.argv.includes('--json');
const UA = 'loopwise-claims-verifier';

const manifest = JSON.parse(await readFile(join(ROOT, 'claims.json'), 'utf8'));

/** A forbidden phrase was found. Distinct from infra and from "could not check". */
class ForbiddenHit extends Error {}

/* ---------------------------------------------------------------- fetch --- */

const apiCache = new Map();
const rawCache = new Map();

async function api(path) {
  if (apiCache.has(path)) return apiCache.get(path);
  const url = `https://api.github.com${path}`;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': UA };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(url, { headers });
  const exhausted = res.headers.get('x-ratelimit-remaining') === '0';
  if (res.status === 404) {
    // GitHub answers 404 both for "this does not exist" and, under rate
    // limiting, for "we are not telling you". Collapsing the second case into
    // the first turns an exhausted API into a confident `false`, which then
    // reads as a drifted claim. Keep them apart.
    if (exhausted) {
      throw new Error(`rate limit exhausted while checking ${path}`);
    }
    apiCache.set(path, null);
    return null;
  }
  if (res.status === 403 || res.status === 429) {
    const reset = res.headers.get('x-ratelimit-reset');
    throw new Error(
      `GitHub API rate limit hit on ${path}` +
        (reset ? ` (resets ${new Date(Number(reset) * 1000).toISOString()})` : '') +
        '. Set GITHUB_TOKEN to raise the limit.'
    );
  }
  if (!res.ok) throw new Error(`GitHub API ${res.status} on ${path}`);
  const json = await res.json();
  apiCache.set(path, json);
  return json;
}

const branchCache = new Map();

/** raw.githubusercontent needs an explicit ref: /owner/repo/<ref>/<path>. */
async function defaultBranch(repo) {
  if (branchCache.has(repo)) return branchCache.get(repo);
  const meta = await api(`/repos/${repo}`);
  const b = meta?.default_branch ?? 'main';
  branchCache.set(repo, b);
  return b;
}

async function raw(repo, path) {
  const key = `${repo}/${path}`;
  if (rawCache.has(key)) return rawCache.get(key);
  const ref = await defaultBranch(repo);
  const url = `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) {
    // 404 means the file this claim depends on is gone. Returning null sends
    // that down the "not found -> hard failure" path, which is correct: the
    // page still asserts the Python floor even though ci.yml no longer
    // exists. Throwing instead produced a quiet "unverified" and exit 0.
    if (res.status === 404) {
      rawCache.set(key, null);
      return null;
    }
    throw new Error(`could not fetch ${repo}/${ref}/${path} (HTTP ${res.status})`);
  }
  const text = await res.text();
  rawCache.set(key, text);
  return text;
}

const full = (alias) => {
  const r = manifest.repos[alias];
  if (!r) throw new Error(`unknown repo alias "${alias}" in claims.json`);
  return r;
};

function dig(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

/* --------------------------------------------------------------- checks --- */

const versionKey = (s) => {
  const [maj, min] = String(s).split('.').map((n) => parseInt(n, 10) || 0);
  return maj * 1000 + min;
};

const checks = {
  async repo({ repo, field }) {
    const r = await api(`/repos/${full(repo)}`);
    return r ? dig(r, field) : null;
  },

  async pathExists({ repo, path }) {
    const r = await api(`/repos/${full(repo)}/contents/${path}`);
    return r !== null;
  },

  async dirCount({ repo, path, exclude = [] }) {
    const r = await api(`/repos/${full(repo)}/contents/${path}`);
    if (!r) return null;
    return r.filter((f) => f.type === 'file' && !exclude.includes(f.name)).length;
  },

  async releaseCount({ repo }) {
    const r = await api(`/repos/${full(repo)}/releases?per_page=100`);
    return Array.isArray(r) ? r.length : null;
  },

  /**
   * State of one specific issue. Preferred over counting open issues:
   * open_issues_count also counts open pull requests, and it drifts every
   * time anything is triaged, so asserting it would fail CI for no useful
   * reason.
   */
  async issueState({ repo, number }) {
    const r = await api(`/repos/${full(repo)}/issues/${number}`);
    return r ? r.state : null;
  },

  async latestRelease({ repo, field }) {
    const r = await api(`/repos/${full(repo)}/releases?per_page=100`);
    if (!Array.isArray(r) || r.length === 0) return null;
    // newest by publish date, not API order
    const newest = [...r].sort((a, b) =>
      String(b.published_at ?? '').localeCompare(String(a.published_at ?? ''))
    )[0];
    return dig(newest, field);
  },

  /**
   * Release date of the newest release, as YYYY-MM-DD.
   *
   * Separate from latestRelease because the site prints a date in prose
   * ("the latest tagged 22 July 2026") and a full ISO timestamp in the
   * manifest would fail on every clock tick. Date-only is the resolution the
   * page actually states.
   */
  async latestReleaseDate({ repo }) {
    const r = await api(`/repos/${full(repo)}/releases?per_page=100`);
    if (!Array.isArray(r) || r.length === 0) return null;
    const newest = [...r].sort((a, b) =>
      String(b.published_at ?? '').localeCompare(String(a.published_at ?? ''))
    )[0];
    return newest.published_at ? String(newest.published_at).slice(0, 10) : null;
  },

  /**
   * Just the year and month of the newest release, as YYYY-MM.
   *
   * The homepage prints prose ("Latest bridge release · November 2026") with
   * no day, so asserting the full date there would fail on a new release in
   * the same month for no reason. This is the resolution that sentence
   * actually claims.
   */
  async latestReleaseMonth({ repo }) {
    const r = await api(`/repos/${full(repo)}/releases?per_page=100`);
    if (!Array.isArray(r) || r.length === 0) return null;
    const newest = [...r].sort((a, b) =>
      String(b.published_at ?? '').localeCompare(String(a.published_at ?? ''))
    )[0];
    return newest.published_at ? String(newest.published_at).slice(0, 7) : null;
  },

  /**
   * Sum of release counts over an explicit list of repos.
   *
   * The /build/ page states a total across the public repos. That total must
   * be summed from the same per-repo numbers the page states, never inferred:
   * a total that is computed from a different set of repos than the page
   * lists would agree today and diverge the moment a repo is added.
   */
  async releaseCountSum({ repos }) {
    if (!Array.isArray(repos) || repos.length === 0) {
      throw new Error('releaseCountSum needs a non-empty "repos" array');
    }
    const counts = await Promise.all(
      repos.map(async (alias) => {
        const r = await api(`/repos/${full(alias)}/releases?per_page=100`);
        return Array.isArray(r) ? r.length : null;
      })
    );
    if (counts.some((c) => c === null)) return null;
    return counts.reduce((a, b) => a + b, 0);
  },

  /**
   * A YAML flow array of integers under `key`, e.g. `node: [20, 22]`.
   *
   * ciMatrix cannot read this: it looks for dotted versions like 3.13, and a
   * Node major is a bare integer. Reading it as "no match" would silently
   * unverify the claim instead of failing it.
   */
  async numberArray({ repo, path, key }) {
    const text = await raw(full(repo), path);
    if (!text) return null;
    const m = text.match(new RegExp(`^\\s*${key}\\s*:\\s*\\[([^\\]]+)\\]`, 'm'));
    if (!m) return null;
    const nums = [...m[1].matchAll(/\d+/g)].map((v) => v[0]);
    if (nums.length === 0) return null;
    return [...new Set(nums)].join(',');
  },

  async tomlKey({ repo, path, key }) {
    const text = await raw(full(repo), path);
    if (!text) return null;
    const m = text.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm'));
    return m ? m[1] : null;
  },

  async ciMatrix({ repo, path, key, pick = 'min' }) {
    const text = await raw(full(repo), path);
    if (!text) return null;
    // matches: python-version: ['3.9', '3.10']  |  python-version: [3.9, 3.10]
    const m = text.match(new RegExp(`${key}\\s*:\\s*\\[([^\\]]+)\\]`));
    if (!m) return null;
    const versions = [...m[1].matchAll(/\d+\.\d+/g)].map((v) => v[0]);
    if (versions.length === 0) return null;
    const sorted = [...versions].sort((a, b) => versionKey(a) - versionKey(b));
    // de-duplicate so a repeated version cannot skew min/max
    const unique = [...new Set(sorted)];
    return pick === 'max' ? unique[unique.length - 1] : unique[0];
  },

  /**
   * A phrasing that must not appear anywhere on the site.
   *
   * Why a regex and not a literal: the "no hardware has run it" claim survived a
   * sweep on 2026-12-03 that replaced seven exact strings, because the eighth
   * said "nothing has run on real hardware yet". A checker keyed to exact
   * wording only catches the wording somebody already thought of. This one
   * catches the assertion however it is phrased.
   *
   * Searches every published page plus llms.txt, because a false claim in the
   * machine-readable surface reaches agents that never see the HTML.
   */
  async forbidden(check) {
    const re = new RegExp(check.pattern, 'i');
    const files = ['index.html', 'build.html', 'research.html', 'llms.txt'];
    const hits = [];
    for (const file of files) {
      const body = readFileSync(join(ROOT, file), 'utf8');
      const lines = body.split('\n');
      lines.forEach((line, i) => {
        if (re.test(line)) hits.push(`${file}:${i + 1}`);
      });
    }
    // Returns null on a hit so the caller's existing null-handling (a hard
    // FAIL, with the note attached) reports it; returns true when clean.
    if (hits.length) {
      throw new ForbiddenHit(`found in ${hits.join(', ')}`);
    }
    return true;
  },

  async countPublicTools() {
    // Measured from the manifest's explicit tools list. Deriving it from the
    // repository count happens to give the same answer today, which is
    // exactly why it must not be derived: the day carelink-api-research
    // becomes a runnable tool, the derived number goes quietly wrong.
    const names = (manifest.tools ?? []).map((alias) => full(alias));
    const flags = await Promise.all(names.map(async (n) => {
      const r = await api(`/repos/${n}`);
      return r ? r.private !== true : false;
    }));
    return flags.filter(Boolean).length;
  },

  async countPublicOf() {
    const names = Object.values(manifest.repos);
    // Read .private rather than treating a 404 as "private": an authenticated
    // request for your own private repo returns 200, not 404, so a
    // status-code check would quietly count nightscout-mcp as public.
    //
    // Errors must propagate. Swallowing them and defaulting to `false` turns
    // a rate-limited request into a confident "not public", which then reads
    // as a drifted claim — precisely the failure this script exists to catch
    // honestly.
    const flags = await Promise.all(names.map(async (n) => {
      const r = await api(`/repos/${n}`);
      return r ? r.private !== true : false;
    }));
    return flags.filter(Boolean).length;
  },
};

/* ----------------------------------------------------------------- main --- */

const results = [];
let hardFailures = 0;
let softFailures = 0;
let infraFailures = 0;

const INFRA = /rate limit|HTTP 5\d\d|ENOTFOUND|ECONNRESET|EAI_AGAIN|fetch failed|network/i;

for (const claim of manifest.claims) {
  const { check } = claim;
  const fn = checks[check?.type];
  let actual;
  let error = null;

  if (!fn) {
    error = `unknown check type "${check?.type}"`;
  } else {
    try {
      actual = await fn(check);
    } catch (e) {
      // Keep the ERROR OBJECT, not its message: the caller distinguishes a
      // forbidden phrase (a real failure) from infrastructure (not a claim
      // problem) by `instanceof`, which a string destroys. Flattening it here
      // made every forbidden hit report as merely "unverified" — a warning on a
      // green build, which is the one outcome that must never happen.
      error = e;
    }
  }

  // Three outcomes, kept strictly separate on purpose:
  //   FAIL        the claim disagrees with reality -> the build should fail
  //   UNVERIFIED  we could not check it              -> a warning, not a failure
  //   INFRA       the API was unreachable            -> NOT a claim problem
  // Conflating the last two makes a transient rate limit look like a false
  // claim on the site, which is both alarming and wrong.
  if (error instanceof ForbiddenHit) {
    hardFailures += 1;
    results.push({
      id: claim.id,
      pass: false,
      kind: 'FAIL',
      expect: 'absent from every page',
      actual: error.message,
      assertedIn: claim.assertedIn,
      note: claim.note,
    });
    continue;
  }

  if (error) {
    if (INFRA.test(error.message ?? String(error))) {
      infraFailures += 1;
      results.push({ id: claim.id, pass: false, kind: 'INFRA', actual: '(not checked)', error });
      continue;
    }
    softFailures += 1;
    results.push({ id: claim.id, pass: false, kind: 'UNVERIFIED', actual: '(not checked)', error });
    continue;
  }

  if (actual === null) {
    // A 404 is a real answer, not an absence of one: no claim in claims.json
    // expects null, so a repo, directory, issue or file the site depends on
    // has gone missing. That is drift, and it must fail the build. Treating
    // it as merely "unverified" meant deleting docs/adr or closing issue #12
    // left the page still claiming "eight ADRs" and still linking to #12.
    hardFailures += 1;
    results.push({
      id: claim.id,
      pass: false,
      kind: 'FAIL',
      expect: claim.expect,
      actual: 'not found',
      assertedIn: claim.assertedIn,
      note: claim.note,
    });
    continue;
  }

  const pass = JSON.stringify(actual) === JSON.stringify(claim.expect);
  if (pass) {
    results.push({ id: claim.id, pass: true, expect: claim.expect, actual });
  } else {
    hardFailures += 1;
    results.push({
      id: claim.id,
      pass: false,
      kind: 'FAIL',
      expect: claim.expect,
      actual,
      assertedIn: claim.assertedIn,
      note: claim.note,
    });
  }

  // optional: the literal must still be present in the page that states it
  if (claim.htmlMustContain) {
    for (const file of Object.keys(claim.htmlMustContain)) {
      const body = await readFile(join(ROOT, file), 'utf8');
      if (!body.includes(claim.htmlMustContain[file])) {
        hardFailures += 1;
        results.push({
          id: `${claim.id} (html literal in ${file})`,
          pass: false,
          kind: 'FAIL',
          expect: `literal: ${claim.htmlMustContain[file]}`,
          actual: 'absent from the page',
          error: `expected ${file} to still contain: ${claim.htmlMustContain[file]}`,
        });
      }
    }
  }
}

if (AS_JSON) {
  console.log(
    JSON.stringify(
      {
        ok: hardFailures === 0 && softFailures === 0 && infraFailures === 0,
        hardFailures,
        softFailures,
        infraFailures,
        total: results.length,
        results,
      },
      null,
      2
    )
  );
} else {
  const pad = Math.max(...results.map((r) => r.id.length));
  for (const r of results) {
    const mark = r.pass ? 'ok  ' : r.kind === 'INFRA' ? 'net ' : r.kind === 'UNVERIFIED' ? 'warn' : 'FAIL';
    const got = r.actual === null ? 'not found' : JSON.stringify(r.actual);
    console.log(`[${mark}] ${r.id.padEnd(pad)}  expect ${JSON.stringify(r.expect)}  got ${got}`);
    if (r.error) console.log(`         ${r.error}`);
    if (!r.pass && r.kind === 'FAIL' && r.assertedIn) {
      console.log(`         stated in: ${r.assertedIn.join(', ')}`);
    }
    if (!r.pass && r.kind === 'FAIL' && r.note) console.log(`         note: ${r.note}`);
  }
  console.log(
    `\n${results.length} claims checked · ${results.length - hardFailures - softFailures - infraFailures} ok · ` +
      `${hardFailures} failed · ${softFailures} unverified · ${infraFailures} unreachable`
  );
  if (hardFailures) {
    console.log(
      '\nA claim drifted from reality. Either the site is now wrong, or\n' +
        'claims.json is out of date. Fix whichever is actually untrue before merging.'
    );
  }
  if (infraFailures && !hardFailures) {
    console.log(
      '\nSome claims could not be reached. This is a network or rate-limit\n' +
        'problem, NOT evidence that a claim is wrong.'
    );
  }
}

// exit 1 = a claim is wrong (block the merge)
// exit 2 = the check could not run (retry; do not block on it)
process.exit(hardFailures > 0 ? 1 : infraFailures > 0 ? 2 : 0);