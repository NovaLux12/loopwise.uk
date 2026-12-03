# loopwise.uk

The public site for **Loopwise Health** — a bootstrapped health-infrastructure
startup building open Type 1 diabetes tooling.

Live at <https://loopwise.uk/>.

## The three pages

| Page | What it is |
|---|---|
| [`index.html`](index.html) | The everyday-person front door: what you get (a morning brief, a weekly clinic page, a written record), how it works, who it is for, the sample brief, the pilot programme, a plain-language FAQ and contact. The only acronyms on it are Nightscout, CGM and MIT, and each is explained where it appears. |
| [`build.html`](build.html) | The engineering page: the repositories, what each one does, and the claims this project makes about its own work. |
| [`research.html`](research.html) | A read-only research page on the Medtronic CareLink API surface. |

[`llms.txt`](llms.txt) is the same summary written for an agent rather than a
person.

## A site that cannot quietly rot

Every factual figure the pages publish is declared in
[`claims.json`](claims.json) — 29 of them at present — together with the
source it must agree with. [`scripts/verify-claims.mjs`](scripts/verify-claims.mjs)
re-checks each one against the live GitHub API and exits non-zero on drift, so
a stale claim fails the build instead of rotting quietly on a page.

That is the whole point of the mechanism: the site makes claims about
repositories that change on their own schedule, and a claim that stops
matching the repository it describes should be caught by a machine rather than
by a reader noticing.

The check types are the interesting part — they are not all "look up a
repository": `repo`, `ciMatrix`, `countPublicOf`, `countPublicTools`,
`dirCount`, `issueState`, `latestRelease`, `latestReleaseDate`,
`latestReleaseMonth`, `numberArray`, `pathExists`, `releaseCount`,
`releaseCountSum`, `tomlKey`.

## Development

```bash
npm ci
npm test
```

`npm test` runs the four gates CI runs:

- `lint:html` — `html-validate` over the three pages
- `lint:css` — `stylelint` over `styles.css` and `css/`
- `check:links` — internal links and anchors resolve
- `verify:claims` — every published claim still agrees with the GitHub API

## Deployment

The site is served by a Cloudflare Worker. [`wrangler.toml`](wrangler.toml)
holds the routing that keeps it on the `loopwise.uk` edge rather than a
`workers.dev` subdomain — the security headers the Worker sets do not apply off
the edge.

**Deploying is one command.** Push to `main`; the `deploy` workflow verifies,
pins, uploads and confirms. Locally:

```bash
npm run deploy        # verify -> resolve -> pin -> upload -> confirm
npm run deploy:dry    # everything except the upload
```

### Why it is automated now, and why `worker.js` is tracked

The Worker serves static assets from jsDelivr at a **commit pin**, and the pin
is a commit hash. The old process kept `worker.js` out of git — so that the
Worker and the assets it pin could not land in the same commit and chase their
own tail — and bumped the pin by hand, as four steps in this README.

That reasoning was right about the symptom and wrong about the cure. The file
being invisible to the repository was the problem: on 2026-11-12 the site was
pinned and forgotten, and by 2026-12-03 it was serving three-week-old pages
while its own claim checker failed 11 of 29 claims. A red build had no
consequence, because nothing deployed on merge.

So:

- **`worker.js` is tracked.** A pin bump is its own commit. The Worker still
  cannot serve the commit that contains that commit's assets, but now everything
  is in one history and a human can see the pin.
- **[`scripts/deploy.mjs`](scripts/deploy.mjs)** does verify → resolve → pin →
  upload → confirm, and refuses at each step: no upload on a failing claim, no
  pin for a commit jsDelivr has not fetched, no success claim from an upload
  response alone.
- **[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)** runs on
  every push to `main`, gated on `ci` passing. It commits the advanced pin back
  with `[skip ci]` so the bump cannot trigger a deploy loop.

The ordering is the safety property and it is asserted in
[`test/deploy-guards.test.mjs`](test/deploy-guards.test.mjs), so it cannot be
undone by accident.

### What still needs doing by hand

Nothing on a normal deploy. The workflow needs two repository secrets, set
once:

| Secret | What |
|---|---|
| `CLOUDFLARE_API_TOKEN` | scoped to **Workers Scripts: Edit** on this account |
| `CF_ACCOUNT_ID` | the Cloudflare account id |

`compatibility_date` is pinned at upload time by the script, not inherited.

## Licence

MIT. See [`LICENSE`](LICENSE).
