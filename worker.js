// worker.js — Loopwise Health edge worker.
//
// Serves commit-pinned jsDelivr assets with a strict security header set,
// splices a live "repo activity" fragment into the homepage, and serves the
// machine-readable surfaces (/feed.xml, /llms.txt, /robots.txt).
//
// Invariant that must not break: NO JavaScript reaches the browser. CSP
// `script-src 'none'`. All motion on the site is CSS/SMIL. Every GitHub call
// below is made server-side from the Worker, so no new origin ever appears in
// the browser's CSP — `connect-src` is absent and there is no client fetch.

// /llms.txt is served from the commit-pinned CDN (see STATIC below), so this
// array is no longer a second source of truth.
const PIN = 'c2baa3dfc68cae82af6fec8497ff94923da3e39f';
const CDN = 'https://cdn.jsdelivr.net/gh/NovaLux12/loopwise.uk@' + PIN;
const ZONE = 'https://loopwise.uk';
const UA = 'Loopwise-Health-Site/1.0 (+https://loopwise.uk)';

// Browser cache-busting for stylesheets. /css/* responses are immutable for a
// year and their URLs never change, so without a version tag a returning
// visitor keeps the stylesheet their browser cached at its first visit — for
// up to a year, with no revalidation. (Learned 2026-10-17: a phone still
// showed the pre-a15fcf8 four-column proof grid days after the fix shipped,
// because its cached conversion.css was never revalidated.) Every HTML
// response gets a per-pin ?v= stamped onto its stylesheet links, so each
// deploy hands browsers new URLs and the immutable cache stays safe.
const VSTAMP = PIN.slice(0, 8);
const STAMP_RE = /href="(\/(?:styles\.css|css\/[A-Za-z0-9._-]+\.css))"/g;
function stampAssets(html) {
  return html.replace(STAMP_RE, 'href="$1?v=' + VSTAMP + '"');
}

// Deploy note: the Worker's `compatibility_date` must be pinned at deploy time
// (Cloudflare account/worker settings) — it is not expressible inside the
// script. It was previously "" (legacy default). Pin it on every deploy so
// runtime behaviour cannot shift under a platform change.

// Public repos only. nightscout-mcp is a private preview and is deliberately
// absent: it has no public feed, no public repo, and the site says so.
const REPOS = [
  { name: 'carelink-bridge', slug: 'NovaLux12/carelink-bridge' },
  { name: 'ns-reports', slug: 'NovaLux12/ns-reports' },
  { name: 'ns-cgm-graph', slug: 'NovaLux12/ns-cgm-graph' },
  // Read-only API research. No releases yet, so it contributes commit rows to the
  // strip and is skipped by the version meters (the !rel guard below handles it).
  { name: 'carelink-api-research', slug: 'NovaLux12/carelink-api-research' },
];

// Fixed file routes: exact path -> [cdn file, content-type, cache-control].
// HTML stays short-lived (300s); everything else is content-pinned and immutable.
const STATIC = {
  '/styles.css': ['styles.css', 'text/css;charset=utf-8', 'public, max-age=31536000, immutable'],
  '/sitemap.xml': ['sitemap.xml', 'application/xml;charset=utf-8', 'public, max-age=86400'],
  '/site.webmanifest': ['site.webmanifest', 'application/manifest+json;charset=utf-8', 'public, max-age=86400'],
  // Was a hand-inlined array that had to be mirrored by hand. Serving it from
  // the same pinned CDN as everything else makes drift structurally impossible.
  '/llms.txt': ['llms.txt', 'text/plain;charset=utf-8', 'public, max-age=86400'],
};
// HTML routes: request path -> CDN file. Two pages, one code path — the
// <!--ACT--> activity splice, the degraded cache TTL and the fail-soft edge
// cache behave identically for both, so the branches stay in one place.
const HTML_ROUTES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/build/': 'build.html',
  '/build/index.html': 'build.html',
  '/research/': 'research.html',
  '/research/index.html': 'research.html',
};
const CSS_RE = /^\/css\/[A-Za-z0-9][A-Za-z0-9._-]*\.css$/;
// One or more path segments under /assets/ — the fonts live in assets/fonts/.
// Each segment must start alphanumeric, so `..` can never match and traversal stays blocked.
const ASSET_RE = /^\/assets\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.(svg|png|jpg|jpeg|webp|avif|woff2)$/;
const ASSET_CT = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif', woff2: 'font/woff2' };

// Security headers. `style-src` carries no 'unsafe-inline': the page has zero
// inline <style> blocks and zero style="" attributes (verified), so the
// allowance was a hole for nothing. `frame-ancestors 'none'` — nothing here
// is ever framed and there is no embed use case.
const SEC = {
  'content-security-policy':
    "default-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; " +
    "script-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; " +
    "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-content-type-options': 'nosniff',
};

// Attach the security headers to a response that was built without them.
// Applied to every response, including error and redirect paths, so the CSP
// story holds everywhere rather than only on 200s.

// waitUntil is optional. On a legacy/unset compatibility_date the module-worker
// context does not provide it, and an unguarded call turns a successful
// fragment into a thrown error - which the caller reads as "no fragment" and
// replaces with the fallback. Background writes are an optimisation; they must
// never be able to blank the feature they were meant to speed up.
function whenReady(ctx, promise) {
  if (ctx && typeof ctx.waitUntil === 'function') {
    try { ctx.waitUntil(promise); return; } catch (e) { /* fall through */ }
  }
  // No waitUntil: swallow, do not await. Never let this surface.
  Promise.resolve(promise).catch(() => {});
}

function secured(resp, extra) {
  const h = new Headers(resp.headers);
  for (const [k, v] of Object.entries(SEC)) h.set(k, v);
  if (extra) for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

const TEXT_BODY = (s) => new Response(s, { status: 405 });

// ---------------------------------------------------------------------------
// GitHub activity fragment
// ---------------------------------------------------------------------------

// Atom has no published/updated ambiguity to exploit: releases.atom entries
// carry only <updated>, which for a release is the publish timestamp.
// Nothing here depends on feed history older than ~30 days (GitHub's 2025
// retention cut), so that window is a non-issue for a "latest N" strip.
function parseAtom(xml) {
  const entries = [];
  const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const block = m[1];
    const grab = (tag) => {
      const r = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/' + tag + '>').exec(block);
      return r ? r[1] : '';
    };
    const link = /<link\b[^>]*href="([^"]+)"[^>]*\/?>/.exec(block);
    const updated = grab('updated');
    entries.push({
      title: (grab('title') || '').replace(/\s+/g, ' ').trim(),
      updated: updated ? new Date(updated) : null,
      href: link ? link[1] : '',
    });
  }
  return entries.filter((e) => e.title && e.updated && e.href);
}

function fmtStamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return p(d.getUTCDate()) + ' ' + months[d.getUTCMonth()] + ' · ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}

// Every value that enters the fragment is escaped. Feed text is untrusted:
// release notes and commit titles are arbitrary strings, including bot ones.
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function kindOf(entry) {
  // Classify by URL, never by title text. Release-feed titles are inconsistent
  // ("carelink-bridge v0.2.0", "v0.1.6 — doctor pre-flight …", "v0.1.0"), so
  // parsing them is unreliable; the href shape is not.
  if (entry.href.includes('/releases/tag/')) {
    return { kind: 'release', version: entry.href.split('/releases/tag/')[1] };
  }
  if (entry.href.includes('/commit/')) return { kind: 'commit' };
  return { kind: 'other' };
}

const ACT_KEY = 'https://loopwise.uk/__activity';
// 30 min. Decoupled from the 300s HTML TTL on purpose: the page can re-render
// more often than the feeds are re-fetched, and the stamp inside the fragment
// is what tells the reader how fresh it actually is.
const ACT_TTL = 1800;

async function fetchAtom(slug, path, ctx) {
  const r = await fetch('https://github.com/' + slug + '/' + path, {
    headers: { 'User-Agent': UA },
    // 3s was too tight for a cold isolate: a burst of six outlived the
    // signal and every request in the burst rejected at once.
    signal: AbortSignal.timeout(8000),
    cf: { cacheTtl: ACT_TTL, cacheEverything: true },
  });
  if (!r.ok) {
    console.error('atom fetch failed', slug + '/' + path, r.status);
    throw new Error(slug + '/' + path + ' -> ' + r.status);
  }
  return r.text();
}

async function buildFragment(ctx) {
  // Two waves of three, not one burst of six. The single burst was the
  // difference between this returning rows and returning nothing; three
  // concurrent requests is the shape that verifiably works (it is what
  // /feed.xml does, and /feed.xml serves fine from the same edge).
  const wave = (paths) =>
    Promise.allSettled(
      REPOS.map((repo) =>
        paths.map(([path]) =>
          fetchAtom(repo.slug, path, ctx).then((xml) => ({ repo, xml }))
        )
      ).flat()
    );
  const settled = [
    ...(await wave([['releases.atom', 'release']])),
    ...(await wave([['commits/main.atom', 'commit']])),
  ];
  const failed = settled.filter((x) => x.status === 'rejected').length;
  if (failed) console.error('activity wave failures', failed, '/', settled.length);
  const events = [];
  for (const s of settled) {
    if (s.status !== 'fulfilled') continue;
    const { repo, xml } = s.value;
    for (const raw of parseAtom(xml)) {
      const { kind, version } = kindOf(raw);
      if (kind === 'other') continue;
      events.push({
        repo, kind,
        label: kind === 'release' && version ? version : raw.title,
        when: raw.updated,
        href: raw.href,
      });
    }
  }
  if (!events.length) return null;
  events.sort((a, b) => b.when - a.when);

  // Per-repo facts: newest release and newest push. These are the honest
  // momentum signal — the gap between them is what shows active maintenance.
  // Deliberately NOT aggregated across repos (an earlier "10 releases · latest
  // v0.1.0" rollup read as if the flagship's newest release was v0.1.0).
  const meters = REPOS.map((repo) => {
    const mine = events.filter((e) => e.repo.name === repo.name);
    const rel = mine.find((e) => e.kind === 'release');
    const push = mine[0];
    if (!rel || !push) return null;
    return { repo, rel, push };
  }).filter(Boolean);

  const shown = [];
  const perRepo = {};
  for (const e of events) {
    perRepo[e.repo.name] = (perRepo[e.repo.name] || 0) + 1;
    // Release rows always surface; commits are capped per repo so one busy
    // repo's dependency bumps cannot fill the whole strip.
    if (e.kind === 'release' || perRepo[e.repo.name] <= 2) shown.push(e);
    if (shown.length >= 6) break;
  }

  const newest = events[0].when;

  const rows = shown.map((e) =>
    '<li class="act-row">' +
      '<span class="act-when"><time datetime="' + e.when.toISOString() + '">' + fmtStamp(e.when) + '</time></span>' +
      '<span class="act-what"><b>' + esc(e.repo.name) + '</b> ' +
      (e.kind === 'release'
        ? '<code>' + esc(e.label) + '</code> released'
        : esc(e.label)) +
      '</span>' +
      '<a class="act-go" href="' + esc(e.href) + '" rel="noreferrer">' +
      (e.kind === 'release' ? 'notes&#8599;' : 'history&#8599;') + '</a>' +
    '</li>'
  ).join('');

  const meterRows = meters.map((m) =>
    '<div class="act-meter">' +
      '<dt>' + esc(m.repo.name) + '</dt>' +
      '<dd><code>' + esc(m.rel.label) + '</code> ' + fmtStamp(m.rel.when) +
      ' <span class="act-arrow" aria-hidden="true">&#8594;</span> pushed ' +
      '<time datetime="' + m.push.when.toISOString() + '">' + fmtStamp(m.push.when) + '</time></dd>' +
    '</div>'
  ).join('');

  return (
    '<section class="act" data-live="1" aria-labelledby="act-h">' +
      '<div class="act-head">' +
        '<span class="act-kicker" id="act-h">Repo activity</span>' +
        '<span class="act-stamp"><span class="act-dot" aria-hidden="true"></span>' +
        'Updated <time datetime="' + newest.toISOString() + '">' + fmtStamp(newest) + ' UTC</time></span>' +
      '</div>' +
      '<ol class="act-list">' + rows + '</ol>' +
      '<dl class="act-meters">' + meterRows + '</dl>' +
      '<p class="act-note">Live from the four public repos · <code>nightscout-mcp</code> is private</p>' +
    '</section>'
  );
}

// Three-tier degradation. The strip must never be a blank box and the page
// must never 500 because GitHub is unreachable: fresh edge cache, then the
// last known good fragment from KV, then a static fallback that links out.
async function activityFragment(ctx) {
  const cache = caches.default;
  // Validate a cache hit before trusting it. An empty or truncated body would
  // return '' -- falsy -- and the caller would silently substitute the
  // fallback while this bad entry stayed cached for the full ACT_TTL.
  try {
    const hit = await cache.match(ACT_KEY);
    if (hit) {
      const cached = await hit.text();
      if (cached && cached.indexOf('class=\"act\"') !== -1) return cached;
      console.error('activity cache hit discarded', 'len', (cached || '').length);
    }
  } catch (e) {
    console.error('activity cache read threw', e && e.message);
  }
  let frag = null;
  try {
    frag = await buildFragment(ctx);
  } catch (e) {
    console.error('buildFragment threw', e && e.message);
    frag = null;
  }
  if (frag) {
    if (ctx && ctx.env && ctx.env.ACT && ctx.waitUntil) {
      whenReady(ctx, ctx.env.ACT.put('act:lastgood', frag).catch(() => {}));
    }
    const store = new Response(frag, {
      headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=' + ACT_TTL },
    });
    whenReady(ctx, cache.put(ACT_KEY, store).catch(() => {}));
    return frag;
  }
  if (ctx && ctx.env && ctx.env.ACT) {
    try {
      const last = await ctx.env.ACT.get('act:lastgood');
      if (last && last.indexOf('class=\"act\"') !== -1) return last;
    } catch (e) { /* fall through to the static case */ }
  }
  return null;
}

function fallbackFragment() {
  const links = REPOS.map((r) =>
    '<a class="act-go" href="https://github.com/' + esc(r.slug) + '/releases">' + esc(r.name) + '</a>'
  ).join('<span class="act-sep" aria-hidden="true"> · </span>');
  return (
    '<section class="act" data-live="0" aria-labelledby="act-h">' +
      '<div class="act-head">' +
        '<span class="act-kicker" id="act-h">Repo activity</span>' +
        '<span class="act-stamp"><span class="act-dot" aria-hidden="true"></span>' +
        'GitHub unreachable — showing links</span>' +
      '</div>' +
      '<p class="act-err">Check the releases directly: ' + links + '</p>' +
    '</section>'
  );
}

// ---------------------------------------------------------------------------
// Feed: union of the public repos' release feeds
// ---------------------------------------------------------------------------

async function buildFeed(ctx) {
  const settled = await Promise.allSettled(
    REPOS.flatMap((repo) =>
      [['releases.atom']].map(([path]) => fetchAtom(repo.slug, path, ctx).then((xml) => ({ repo, xml })))
    )
  );
  const entries = [];
  for (const s of settled) {
    if (s.status !== 'fulfilled') continue;
    for (const e of parseAtom(s.value.xml)) {
      entries.push({ repo: s.value.repo, e });
    }
  }
  if (!entries.length) return null;
  entries.sort((a, b) => b.e.updated - a.e.updated);

  const items = entries.slice(0, 25).map(({ repo, e }) =>
    '    <entry>\n' +
    '      <title>' + esc(e.title) + '</title>\n' +
    '      <link rel="alternate" type="text/html" href="' + esc(e.href) + '"/>\n' +
    '      <id>' + esc(e.href) + '</id>\n' +
    '      <updated>' + e.updated.toISOString() + '</updated>\n' +
    '      <author><name>' + esc(repo.slug) + '</name></author>\n' +
    '    </entry>'
  ).join('\n');

  return (
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<feed xmlns="http://www.w3.org/2005/Atom">\n' +
    '  <title>Loopwise Health — repository releases</title>\n' +
    '  <link rel="alternate" type="text/html" href="' + ZONE + '/"/>\n' +
    '  <link rel="self" type="application/atom+xml" href="' + ZONE + '/feed.xml"/>\n' +
    '  <id>' + ZONE + '/feed.xml</id>\n' +
    '  <updated>' + entries[0].e.updated.toISOString() + '</updated>\n' +
    items + '\n' +
    '</feed>\n'
  );
}

// ---------------------------------------------------------------------------
// Request handler
// ---------------------------------------------------------------------------

export default {
  async fetch(req, ctx) {
    const u = new URL(req.url);
    if (u.hostname === 'www.loopwise.uk') {
      return secured(Response.redirect('https://loopwise.uk' + u.pathname + u.search, 308));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return secured(new Response('Method not allowed', { status: 405 }));
    }

    if (u.pathname === '/robots.txt') {
      const body =
        'User-agent: *\n' +
        'Allow: /\n' +
        '\n' +
        'Sitemap: ' + ZONE + '/sitemap.xml\n';
      return secured(new Response(body, {
        headers: { 'content-type': 'text/plain;charset=utf-8', 'cache-control': 'public, max-age=86400' },
      }));
    }

    if (u.pathname === '/feed.xml') {
      let xml = null;
      try { xml = await buildFeed(ctx); } catch (e) { xml = null; }
      if (!xml) return secured(new Response('Feed unavailable', { status: 503, headers: { 'content-type': 'text/plain;charset=utf-8' } }));
      return secured(new Response(xml, {
        headers: { 'content-type': 'application/atom+xml;charset=utf-8', 'cache-control': 'public, max-age=' + ACT_TTL },
      }));
    }

    // RFC 9116 vulnerability-disclosure surface. Served from the pinned CDN
    // like llms.txt so there is exactly one source of truth.
    if (u.pathname === '/.well-known/security.txt' || u.pathname === '/security.txt') {
      return upstream('security.txt', 'text/plain;charset=utf-8', 'public, max-age=86400');
    }

    async function upstream(file, ct, cc, st, stamp) {
      // Absolute-URL key: the Cache API needs a full URL, and a bare pathname
      // is not a valid match key in all runtimes.
      const cacheKey = new Request(u.origin + u.pathname);
      const r = await fetch(CDN + '/' + file, {
        cf: { cacheTtl: 300, cacheEverything: true },
        headers: { 'User-Agent': UA },
      });
      if (r.ok) {
        const body = stamp ? stampAssets(await r.text()) : r.body;
        const resp = new Response(body, { status: st || 200, headers: { 'content-type': ct, 'cache-control': cc } });
        // Populate the fail-soft cache so a later CDN blip serves last-known-good.
        try { whenReady(ctx, caches.default.put(cacheKey, resp.clone())); } catch (e) { /* edge cache still applies */ }
        return secured(resp);
      }
      // A jsDelivr blip fails soft: serve the last known good body from the
      // Workers cache instead of a bare 502 on every route. The previous form
      // collapsed "file missing" and "CDN down" into one indistinguishable 502.
      try {
        const cached = await caches.default.match(cacheKey);
        if (cached) return secured(cached);
      } catch (e) { /* no cache — fall through to the 502 */ }
      return secured(new Response('Upstream unavailable', { status: 502 }));
    }

    const htmlFile = HTML_ROUTES[u.pathname];
    if (htmlFile) {
      const cacheKey = new Request(u.origin + u.pathname);
      const r = await fetch(CDN + '/' + htmlFile, {
        cf: { cacheTtl: 300, cacheEverything: true },
        headers: { 'User-Agent': UA },
      });
      if (!r.ok) {
        try {
          const cached = await caches.default.match(cacheKey);
          if (cached) return secured(cached);
        } catch (e) { /* no cache — fall through to the 502 */ }
        return secured(new Response('Upstream unavailable', { status: 502 }));
      }
      let html = await r.text();
      let degraded = false;
      if (html.includes('<!--ACT-->')) {
        let frag = null;
        try { frag = await activityFragment(ctx); } catch (e) {
          console.error('activityFragment threw', e && e.message);
          frag = null;
        }
        if (!frag) { frag = fallbackFragment(); degraded = true; }
        html = html.replace('<!--ACT-->', frag);
      }
      // Version-stamp stylesheet links (immutable caching is only safe when the
      // URL changes whenever the file does — it does, per deploy, via PIN).
      html = stampAssets(html);
      // A GitHub blip must not pin the fallback in place for a full HTML TTL.
      const out = new Response(html, {
        headers: {
          'content-type': 'text/html;charset=utf-8',
          'cache-control': 'public, max-age=' + (degraded ? 60 : 300),
        },
      });
      try { whenReady(ctx, caches.default.put(cacheKey, out.clone())); } catch (e) { /* edge cache still applies */ }
      return secured(out);
    }

    const s = STATIC[u.pathname];
    if (s) return upstream(s[0], s[1], s[2]);
    if (CSS_RE.test(u.pathname)) {
      return upstream(u.pathname.slice(1), 'text/css;charset=utf-8', 'public, max-age=31536000, immutable');
    }
    if (ASSET_RE.test(u.pathname)) {
      const ext = u.pathname.slice(u.pathname.lastIndexOf('.') + 1).toLowerCase();
      return upstream(u.pathname.slice(1), ASSET_CT[ext], 'public, max-age=31536000, immutable');
    }
    // The 404 route is a designed artefact on this site, so it must return the
    // branded body (not a bare status) — which it does, via the pinned CDN.
    return upstream('404.html', 'text/html;charset=utf-8', 'public, max-age=300', 404, true);
  },
};
