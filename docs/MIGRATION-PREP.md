# Migration prep: fixes before the marketplace switch

Branch `claude/migration-prep`, off `seo/release-2026-11`. It is separate from the inventory sync engine
(`claude/inventory-sync`, which has the switch runbook), so each part can be reviewed and shipped on its own.
Nothing here changes a title, canonical, H1, URL or robots tag. Nothing here touches the five EAST-only files.

## Fixed on this branch

### 1. The automated SEO link checks

The internal link check, the key page link audit and the all-locations link audit all fetched a Lovable
preview (`project--4831238c-…-dev.lovable.app`), which answers 403 to every request. So all three failed on
every run since 2026-11-15, whatever the code did, and the scheduled runs on `main` failed every day.

- They now check production, `https://www.poolrentalnearme.com`, the site EAST serves. Pull requests are checked
  against production too: serving a PR's own build in CI would need the service-role key, because the city
  pages read the database with it.
- Gentle with production (`scripts/lib/polite-fetch.mjs`):
  - at most 3 requests at a time, at least 250 ms apart (the two audits used to send every sampled request at
    once);
  - one run per branch: a new push cancels the run before it;
  - a 429 (rate limited) pauses every request, then retries: Retry-After when given, else 5 s doubling to 60 s,
    up to 4 times. A link still rate limited after that is listed as not checked, not as broken. The run fails
    if more than 10% (at least 3) stay unchecked.

  The first CI run at 6 at a time, with two pushes a minute apart, got 429 on 56 of 120 pages. Against a local
  limiter that behaves like production's, the old script reports 71 of 81 pages broken. The new one passes, and
  still fails on a real 404.
- Two checker bugs surfaced once the checks reached a real site, and are fixed:
  - Any `*.poolrentalnearme.com` host was taken as this site. So `https://go.poolrentalnearme.com/app`, a
    working link on the Swimply comparison page, was checked as `www…/app` and reported as a 404. Only `www`
    and the bare domain count now.
  - `sms:` links (the home page's "text Derek") were fetched as pages. Every non-web scheme is skipped now.
- `/wizard/`, the marketplace's listing wizard, is a known route. nginx serves it from WEST today, and the new
  site after the switch.

Checked against production on 2026-12-12 with the workflow settings, one check after another: internal links
120 of 120 OK; the key page audit (`/p/how-it-works`, `/p/hosting`,
`/p/swimply-alternative-vs-pool-rental-near-me`) OK; the all-locations audit (6,251 links) OK. No 429 in any of
them.

### 2. The breadcrumb JSON-LD check

`tool-placeholder.tsx`, the template of seven tool pages (waiver generator, pool rules generator, AI listing
generator, heating cost calculator, wifi guide, start hosting, marketing playbook), drew its own trail. So it
failed the rule that every template renders `BreadcrumbsWithSchema`. It now uses that component. The seven
routes drop the BreadcrumbList they added in `head()`, since the component emits the same one: same items,
same builder (`breadcrumbListItem`). Each page still has exactly one BreadcrumbList. The trail's separator
becomes "›", as on every other template. `bun run check:breadcrumbs` passes (12 templates).

### 3. Test and configuration listings on public pages

Production shows "CONFIG LISTING - DO NOT DELETE" on the Texas state hub and links it from `/p/all-locations`.
Only the listing sitemap applied the rule that keeps it out. The same rule, from one place in
`src/lib/sitemap-rules.ts` (the id list, a title pattern, a slug pattern), is now applied by:

| Reader | How |
|---|---|
| City pages (`city-inventory.functions.ts`, `eligible()`) | in the query |
| Home page city-card counts (`cityCardInventory`) | in the query |
| Home page featured and "near you" listings | on the results |
| State hubs (`/p/pool-rentals-{state}`) | on the results |
| `/p/all-locations` | on the results |

The query form uses PostgREST's `imatch` and keeps rows with no title. It was checked against a real PostgREST
v12 over Postgres 16: of 100,056 rows, exactly the one titled "CONFIG LISTING - DO NOT DELETE" was left out.
Unit tests cover both forms. The failed-reads harness gains an assertion that `/p/all-locations` does not link
the configuration listing: it fails without this change and passes with it. Its stub learned the `match` and
`imatch` operators, which it used to treat as "matches everything".

After the inventory switch, the engine itself keeps these listings out (`exclusion_reason`). This fix covers the
time until then, and the readers the switch does not reach.

### 4. Follow-up reminder links

The "Open follow-ups" link in reminder emails and texts pointed at `https://fresh-web.lovable.app/admin/…`,
which answers 404. It now uses `ADMIN_APP_URL`, which defaults to `https://www.poolrentalnearme.com`, where
`/admin` is served today.

## Prepared, not applied

Each item below needs a decision, sign-off, or access this branch does not have. It is written down exactly so
it can be done in one step.

### Duplicate geographic pages

| Page | Served by | Protected | Title (production) |
|---|---|---|---|
| `/p/sacramento` | `content_pages`, `host_acq_city` template | no | Private Pool Rentals in Sacramento, CA \| Pool Rental Near Me |
| `/p/sacramentobestprivatepools` | `content_pages`, `resource` template | **yes** | Private Pool Rental Sacramento — By the Hour, No Crowds |
| `/riverside` | code route `src/routes/riverside.tsx`, static listing snapshot | no | Pool Rentals in Riverside, CA — Book Private Pools by the Hour |
| `/p/riverside` | `content_pages`, `resource` template | **yes** | Pool Rental Riverside, CA — Private Pools by the Hour |

Each page names itself canonical, and all four are in a sitemap. The protected two must not change without
Derek's sign-off, so every option moves only the unprotected twin. Decide with Search Console data first,
since two pages that earn clicks for different queries are not duplicates.
[`ops/migration-prep/duplicate-geo-pages.sql`](../ops/migration-prep/duplicate-geo-pages.sql) has:
- the read-only query;
- the Search Console check;
- for Sacramento, a canonical option and a 301 option, both commented out, each with its effect and rollback.

Riverside's options are code changes:
- **Canonical:** in `src/routes/riverside.tsx`, `path: "/riverside"` becomes `path: "/p/riverside"`. The page
  stays up, and Google is asked to index `/p/riverside`. Also take `/riverside` out of
  `src/lib/sitemap-static-paths.ts`.
- **301:** replace the route with a redirect to `/p/riverside`, and take it out of `STATIC_URLS`.

Also seen on the protected pages, and left alone:
- `/p/riverside` has two H1s: the page title, and a `#` heading in its body.
- `/p/sacramentobestprivatepools` ships two BreadcrumbList blocks.

### Admin routes at the switch

The pSEO app's admin (66 pages under `/admin`) is served on www today. The new marketplace's owner admin is
`/admin` too, and its path is the platform's, not ours. So at the switch, www's `/admin` goes to the new site,
and the pSEO admin needs its own hostname.

Nothing in the admin code depends on the hostname:
- API calls use a Bearer token.
- Auth redirects use `window.location.origin`.

The steps, all for whoever holds DNS, nginx and Supabase access:
1. A DNS name for EAST (for example `seo-admin.poolrentalnearme.com`), a TLS certificate for it, and a front-door
   rule that sends that host to EAST.
2. Supabase Auth, URL configuration: add `https://<that host>/**` to the allowed redirect URLs. The list is not
   in the repo (`supabase/config.toml` has no `[auth]` section).
3. EAST `.env`: `ADMIN_APP_URL=https://<that host>`, then `pm2 restart fresh-web --update-env && pm2 save`.
4. Sign in again on the new host. The session is kept per origin, in localStorage.

### Sitemaps and listing pages at the switch

The front door's path table is in the marketplace repo (`docs/OLD-LINKS.md`, "Who serves what after the
switch"). The rules that touch this app:
- `/sitemap-marketplace.xml` and `/sitemap-marketplace-*.xml` go to the new site. Every other `/sitemap*` stays
  on EAST.
- `/l/*` goes to the new site. This app's own `/l/$slug/$id` route fetches the listing from Sharetribe on every
  request. Once Sharetribe is off it answers 404, and its Sharetribe calls have no timeout (an EAST patch, see
  the inventory branch's `ops/inventory/east/PATCH-sharetribe-server.md`). It must never receive `/l/*`.
- `/sitemap-listings.xml` lists the old `/l/{slug}/{uuid}` addresses, which the new platform redirects. PR #10,
  shipped at the switch, retires it with a 410 and drops it from the sitemap index; the new site's
  `/sitemap-marketplace.xml` lists the listings from then on.

### Legacy listing redirects

The new platform redirects old `/l/<name>/<Sharetribe id>` addresses to each pool's new page once the live
import has run. Two of the 30 protected pages are bare `/l/{uuid}` addresses, which Sharetribe redirects to the
slugged URL today:
- `/l/686746c5-a106-4282-87a4-bd5060a1941d`
- `/l/68432dcd-183e-4a7c-808c-d30e84706f25`

On the test marketplace both answer 404, because no import has run there. Before the switch, check on the new
site that both forms of both addresses (`/l/{uuid}` and `/l/{slug}/{uuid}`) answer 301 to the right pool.

### State hubs show listings from every state

`/p/pool-rentals-{state}` asks `queryListings` for `stateCode`, but the input validator in
`src/server/sharetribe.functions.ts` has no `stateCode`. So it is dropped, and the hub shows 12 listings from
the whole country.

The one-line fix is adding `stateCode: z.string().length(2).optional()` to the validator. It is not made here,
for two reasons:
- It changes the cards on every state hub. A state with few pools would show fewer cards, or none.
- The path it enables (`searchSyncedListings`) is in EAST's own copy of `sharetribe.server.ts`, which differs
  from the repo.

Needs Derek's sign-off and a look at EAST's copy.

### `/riverside` and `/phoenix` listing snapshots

These two code routes show listings from a committed snapshot of Sharetribe listings
(`src/lib/data/listings-snapshot.json`). By design, they render with no runtime dependency. After the switch,
regenerate the snapshot from `inventory_listings` (or move the two routes to `getCityInventory`), or they keep
showing Sharetribe-era cards.

### Known, not investigated here

`/sitemap-pages-cities.xml` is empty (noted in `docs/OLD-LINKS.md`).
