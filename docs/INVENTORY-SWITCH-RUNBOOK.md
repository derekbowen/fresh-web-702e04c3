# Inventory switch runbook

How production moves from the Sharetribe listing mirror (`synced_listings`) to the provider-independent inventory
(`inventory_listings`), and then from Sharetribe to Sunoblack. The engine is described in
[INVENTORY-SYNC.md](INVENTORY-SYNC.md).

Every step can be undone on its own, and the undo is written next to it (R1 to R9). Nothing here deletes a
listing: the engine only deactivates, and only after a complete, validated read. Sharetribe keeps running until
step 9, and step 9 is the owner's decision.

Nothing in this file runs by itself. Each step is one approval line (I0 to I9, at the end). They are numbered
apart from the release runbook's A-lines (`ops/seo-repairs-2026-11/RELEASE.md`).

## Who does what

| Role | Who | Does |
|---|---|---|
| Owner | Derek | Approves each line, signs off SEO changes, watches Search Console, promotes the Sunoblack test marketplace to live, runs the live import on the marketplace's `/admin/import` |
| EAST operator | a developer with EAST shell, Supabase SQL and front-door access | Runs the commands below |
| Sunoblack | Sunny | The platform items under "What depends on Sunoblack" |

## Production as this runbook expects it (check on the day)

- **EAST** serves fresh-web from 7702845. The release `seo/release-2026-11` (RELEASE.md, A3) is not deployed yet.
  This branch is built on that release (9b2f432) and goes out after it, as its own deploy.
- **`synced_listings`** was last refreshed on 2026-09-25. RELEASE.md step 6 (A13) installs `prnm-listing-sync`,
  which refreshes it every 15 minutes. Rollback R5 returns public pages to `synced_listings`, so it is only a
  good rollback once that job runs.
- **The five EAST-only files** (RELEASE.md section 0) are not changed by this branch:
  `git diff --name-only origin/seo/release-2026-11...claude/inventory-sync` names none of them. The one change
  this branch needs in one of them is written as a patch for EAST, step 4.
- **No migration applies itself.** No GitHub workflow applies `supabase/migrations/`. Production migrations are
  applied by hand, like `20260917000000_…` was. Before merging, check that no tool connected to the repository
  (Lovable, for one) applies migrations on merge.

```sh
curl -s https://www.poolrentalnearme.com/fw-assets/__build.json        # sha, dirty, dirtyFiles
```

## Step 0. Deploy the code (I0)

Merge `claude/inventory-sync` into the release line after `seo/release-2026-11` is live, then deploy with
`ops/deploy-east.sh`, as every EAST deploy goes. The code is inert until later steps:
- public pages read `synced_listings` while `INVENTORY_READ_SOURCE` is unset;
- no job runs until step 3 installs the cron line;
- the two new hooks need the admin token and are only called by hand.

**Check:** `npm run guardrail` is green (the 30 protected pages keep their titles, H1s, canonicals and status).
`/fw-assets/__build.json` shows the deployed SHA.

**R0:** the deploy tool's own rollback (RELEASE.md, "EAST rollback"). About 1 minute.

## Step 1. Create the inventory tables (I1)

Apply `supabase/migrations/20261212100000_inventory_sync_engine.sql` to the production project, by hand.
It only creates objects; it changes no existing table.

**Check** (SQL editor):

```sql
select table_name from information_schema.tables
 where table_schema = 'public' and table_name like 'inventory%' order by 1;
-- inventory_listings, inventory_listings_compat, inventory_settings, inventory_sync_last_success,
-- inventory_sync_lock, inventory_sync_runs
select value from inventory_settings where key = 'public_provider';            -- sharetribe
select has_table_privilege('anon', 'inventory_listings', 'select');            -- false
select has_table_privilege('authenticated', 'inventory_listings', 'select');   -- false
```

**R1:** `ops/inventory/rollback-migration.sql`. It drops only what the migration created. Run it only while R3
and R5 are in effect (no cron, read source unset). Tested on a fresh database: apply, then rollback (0
relations and 0 functions left), then apply again.

## Step 2. Sharetribe dry run (I2)

On EAST, in `/home/ubuntu/fresh-web`, as ubuntu:

```sh
npm run inventory:build
node --env-file=.env ops/inventory/dist/run.mjs --mode=full     # INVENTORY_SYNC_ENABLED unset: a dry run
```

It reads every Sharetribe listing, validates, and reports what it would write. It writes only the run record.

**Check** the JSON on the last line:
- `status` is `dry_run`;
- `presentAfter` is close to the published count in `synced_listings`
  (`select count(*) from synced_listings where state = 'published' and not is_deleted`);
- `invalid` and `rejected` are 0 or explained by `samples`;
- `excluded` covers the configuration listing.

**R2:** nothing to undo.

## Step 3. Sharetribe shadow writing (I3)

The inventory fills from Sharetribe next to `synced_listings`. Public pages still read `synced_listings`.

1. Add `INVENTORY_SYNC_ENABLED=1` to `/home/ubuntu/fresh-web/.env`. The job reads `.env` itself, so the app
   needs no restart.
2. Run once by hand: `node --env-file=.env ops/inventory/dist/run.mjs --mode=full`. Expect `success`, with
   `inserted` equal to `presentAfter`.
3. Install the job:

   ```sh
   install -m 0750 -o ubuntu -g ubuntu ops/inventory/east/prnm-inventory-sync.sh /home/ubuntu/bin/
   sudo -u ubuntu bash -c '(crontab -l 2>/dev/null; cat ops/inventory/east/prnm-inventory-sync.cron) | crontab -'
   ```

Disclosure, to repeat in the message that installs it:

| | |
|---|---|
| Name | `prnm-inventory-sync` (crontab of user ubuntu on EAST) |
| Schedule | `40 */3 * * *` full read; `10` past every other hour incremental |
| Runs | `/usr/bin/flock -n /home/ubuntu/locks/prnm-inventory-sync.lock /home/ubuntu/bin/prnm-inventory-sync.sh full\|incremental >> /home/ubuntu/logs/inventory-sync.log 2>&1` |
| What that does | Reads the provider named by `INVENTORY_PROVIDER` and writes `inventory_listings` and `inventory_sync_runs` only. Never deletes; deactivates only after a complete, validated read that passes the reduction guard |
| Stop | `touch /home/ubuntu/locks/INVENTORY_SYNC_STOP` (each tick then logs `skip` and exits 0) |
| Remove | `sudo -u ubuntu crontab -l \| grep -v prnm-inventory-sync \| sudo -u ubuntu crontab -` |

**Check** after 24 hours:
- `/home/ubuntu/logs/inventory-sync.log` has `ok` lines and no `FAIL`;
- `ops/inventory/compare.sql` in the SQL editor: counts match, and each one-sided id or difference has a reason;
- the status hook answers 200 (see "Monitoring").

**R3:** touch the stop file, or remove the cron line. The rows stay, and public pages never read them at this
step.

## Step 4. Patch EAST's listing search (I4)

`searchSyncedListings` is in EAST's own copy of `src/server/sharetribe.server.ts`, so this branch leaves it
alone. Apply `ops/inventory/east/PATCH-sharetribe-server.md` on EAST, then pin the file again, as the patch
says. Without it, the home page's featured and nearby cards and the state hubs keep reading `synced_listings`
after step 5.

**Check:** the patch's own checks, then `npm run guardrail`.

**R4:** put back the copy saved before the edit and its old pin line, then redeploy (the patch file says how).

## Step 5. Public pages read the inventory (I5)

1. Add `INVENTORY_READ_SOURCE=inventory` to `.env`.
2. `pm2 restart fresh-web --update-env && pm2 save`. The app's environment is pm2's, not `.env`'s.

The provider is still Sharetribe, so the cards show the same pools from a fresher table.

**Check:**
- `npm run guardrail` is green;
- the status hook shows `"readSource":"inventory"` and `"publicProvider":"sharetribe"`;
- `/p/pool-rentals-texas` has no configuration-listing card;
- `/sitemap-listings.xml` has about as many `<loc>` lines as before (it lives until PR #10 ships at step 7);
- a city page with pools still shows them, and a city without any shows the nearby section labelled as
  nearby.

**R5:** remove `INVENTORY_READ_SOURCE` from `.env`, then run the same pm2 restart. Public pages are back on
`synced_listings`, which `prnm-listing-sync` (A13) keeps fresh. About 1 minute.

## Step 6. Sunoblack shadow (I6)

**Needs first:** the Sunoblack test marketplace promoted to live with feed v1
(`/feeds/v1/inventory.json`), and the owner's live import done.

Rows are kept per provider, so Sunoblack rows can fill next to the Sharetribe rows while the public pages still
show Sharetribe's. A variable given on the command line wins over `--env-file`:

```sh
INVENTORY_PROVIDER=sunoblack SUNOBLACK_FEED_URL=https://<live marketplace>/feeds/v1/inventory.json \
  node --env-file=.env ops/inventory/dist/run.mjs --mode=full --dry-run
INVENTORY_PROVIDER=sunoblack SUNOBLACK_FEED_URL=https://<live marketplace>/feeds/v1/inventory.json \
  node --env-file=.env ops/inventory/dist/run.mjs --mode=full
```

A full read takes about one feed request per 15 listings.

**Check:**
- the first run is `success`;
- `presentAfter` is close to the Sharetribe count;
- `compare.sql`, section 4, per state: the two providers' counts are close, and each gap is explained (a pool
  not imported, a pool imported twice).

**R6:** nothing is public yet. To clear the shadow rows:
`update inventory_listings set is_active = false where provider = 'sunoblack'`.

## Step 7. Switch to Sunoblack at the marketplace cutover (I7)

Same day as the front door sends `/l/*` and the marketplace sitemaps to the new site (marketplace repo,
`docs/OLD-LINKS.md`; this repo, `docs/MIGRATION-PREP.md` on `claude/migration-prep`).

1. In `.env`: `INVENTORY_PROVIDER=sunoblack` and `SUNOBLACK_FEED_URL=…`. The job reads these at its next tick.
2. In SQL: `update inventory_settings set value = 'sunoblack' where key = 'public_provider';`. The view switches
   at once.
3. `pm2 restart fresh-web --update-env && pm2 save`, so the status hook reports the new provider.

**Check:**
- `npm run guardrail` is green;
- the status hook answers 200 with `"provider":"sunoblack"` and `"publicProvider":"sunoblack"`;
- a sample of `/l/{id}` addresses from the new site's `/sitemap-marketplace.xml` answers 200. PR #10, shipped
  at the switch, retires `/sitemap-listings.xml` with a 410 and drops it from the sitemap index;
- both forms of the two protected bare addresses (`/l/686746c5-a106-4282-87a4-bd5060a1941d`,
  `/l/68432dcd-183e-4a7c-808c-d30e84706f25`) answer 301 to the right pool;
- the home page, a state hub and two city pages show cards that open.

**R7:** `update inventory_settings set value = 'sharetribe' where key = 'public_provider';`. Public pages are
back on the Sharetribe rows at once. Then set `.env` back and run the pm2 restart. The Sharetribe rows were left
alone by every Sunoblack run.

## Step 8. Monitor for two weeks (I8)

See "Monitoring". Rollback stays R7 for the whole period.

## Step 9. Retire the Sharetribe mirror (I9, owner's decision)

Only after both of these:
- every request-time Sharetribe read below is gone or replaced;
- the owner decides to end Sharetribe.

Then stop `prnm-listing-sync` (its stop file, then remove its cron line). Keep `synced_listings` and the
Sharetribe rows of `inventory_listings` as the record. Cancelling Sharetribe is not part of this runbook.

**R9:** remove the stop file, or put the cron line back.

## Monitoring

**Status hook.** `GET /api/public/hooks/inventory-status` answers 200 while healthy, 503 otherwise. Healthy
means the last success is under `INVENTORY_STALE_HOURS` (default 3) old and the last run did not fail. It needs
the admin token. On EAST, send the token on stdin, as `prnm-listing-sync.sh` does, so it never appears in the
process list:

```sh
printf 'x-admin-token: %s\n' "$(grep -m1 '^HOOKS_ADMIN_TOKEN=' .env | cut -d= -f2-)" \
  | curl -sS -H @- http://127.0.0.1:3000/api/public/hooks/inventory-status
```

Its JSON carries:
- `provider`, `readSource`, `publicProvider`;
- `lastSuccess` and `lastSuccessAgeHours`;
- `activeListings`, `publicListings`;
- the last runs, each with its counts, warnings and error code.

**Log.** `/home/ubuntu/logs/inventory-sync.log`: one line per run, `ok`, `skip` or `FAIL`, with the run record.

**When a run fails.** It fails safe: the last good snapshot stays public. The `errorCode` says why:

| errorCode | Meaning | What to do |
|---|---|---|
| `unavailable` | The provider did not answer (network, 5xx, 429, timeouts), after retries | Nothing, if the next run succeeds. If it keeps failing, check the provider |
| `restart` | Listings kept moving under the cursor, after 3 fresh starts | Nothing, if the next run succeeds |
| `incomplete` | Paging ended early or looped, or fell short of the provider's total | Usually a paging fault. Check the feed |
| `malformed` | A page did not match the contract, or over 5% of records were invalid | Read `samples`. Usually a feed contract change |
| `reduction` | Over 20% of active listings would go, or all of them | If the drop is real (a bulk unpublish), confirm it once with `--allow-drop-to=N`, where N is the count expected to stay |
| `config` | A setting is missing or invalid (for example `SUNOBLACK_FEED_URL`) | Fix `.env` |
| `store` | The database refused a read or write | Check Supabase |

A run that finds another run holding the lock ends as `skipped`, not failed, and the tick logs `skip`.

**Search Console.** The owner watches indexed pages and impressions for `/l/` and `/p/` weekly for the two weeks
after steps 5 and 7.

**Guardrail.** `npm run guardrail` after each step, and daily for the two weeks after step 7.

## Rollback at a glance

| Undo | What | Time |
|---|---|---|
| R7 | `public_provider` back to `sharetribe`, `.env` back, pm2 restart | instant (view); 1 minute (restart) |
| R5 | `INVENTORY_READ_SOURCE` removed, pm2 restart | 1 minute |
| R4 | `sharetribe.server.ts` from the copy saved before the patch, redeploy | 5 minutes |
| R3 | stop file, or remove the cron line | instant |
| R1 | `ops/inventory/rollback-migration.sql` (after R5 and R3) | instant |
| R0 | deploy tool rollback | 1 minute |

Undo in reverse order: R7, then R5, R4, R3, R1, R0. Each one is safe on its own. R7 alone covers a bad Sunoblack
switch.

## What depends on Sunoblack (exact)

These are platform items for Sunny. Everything else is built.

1. **Index paging.** The feed pages `api.listingIndex()` with `{ after }` and its `next` cursor. This works on
   test but is not documented. Needed: confirmation that it is stable, or the documented way to page.
2. **Bulk listing details.** The feed reads 15 listings per request, because of the 20-calls-per-request limit.
   100,000 pools is about 6,700 requests per full read, and an incremental read still walks the whole index.
   Needed: a call that returns several listings' public fields at once, or an index filtered by update time.
3. **Publication time.** Listings have no published-at field, so the engine records when it first saw each
   one. Needed, only if exact publication dates matter: that field in `api.listing()`.
4. **Source size.** The marketplace source is capped at 1,000,000 characters, so the feed's place table holds
   3,692 places. Not a blocker: this app re-resolves every listing against all 31,824 US places.
5. **Old listing addresses.** After the live import, the new site must redirect both forms of every
   Sharetribe address (`/l/{uuid}` and `/l/{slug}/{uuid}`) to the pool's new page. That includes the two
   protected bare addresses above. Not testable until the live import has run.

## Request-time Sharetribe reads (all must go before step 9)

Steps 5 and 7 move every listing card and sitemap onto the inventory. These calls still go to Sharetribe while
a page renders, or while a job or admin tool runs:

| Where | What calls Sharetribe | Used by |
|---|---|---|
| `src/server/sharetribe.server.ts` (EAST-only) | `fetchListing` | the `/l/$slug/$id` route (`getListing`). The front door sends `/l/*` to the new site at step 7, so this route then gets no traffic |
| same | `fetchShareListing` | the home page's Jan card; `/p/jan`, `/p/lukes-lounge` (`getShareListing`) |
| same | `searchListings`, its direct path | home featured and nearby cards, and state hubs, until the step 4 patch |
| same | `fetchAvailableTimeSlots` | `src/lib/availability.functions.ts`, then `availability-calendar.tsx` |
| same | `fetchListingsByIds` | `WINTER_FEATURED_LISTING_IDS` and `CURATED_LISTING_IDS` in `home-data.functions.ts` |
| `src/server/sharetribe-mirror.server.ts` | the mirror sync | hook `sync-sharetribe-mirror`, `/admin/sharetribe` |
| `src/server/affiliate-sync.server.ts` | commissions | hook `sync-affiliate-commissions` |
| `src/server/sharetribe-prune.functions.ts` | prune | `/admin/sharetribe-prune` |
| `src/server/listing-sync.server.ts` (EAST-only) | the `synced_listings` mirror | `prnm-listing-sync` |
| `ops/host-lifecycle/src/sharetribe.ts` | host emails | the host-lifecycle job |

Each one needs one of three things: a Sunoblack equivalent, a read from `inventory_listings`, or removal.
The Sharetribe calls have no timeout, so if Sharetribe is switched off while any of them remains, the page
waits. The step 4 patch file suggests `AbortSignal.timeout(10_000)` on the two fetch helpers, which bounds the
wait.

## Approval lines

One line, one decision. Nothing outside a Yes line is done.

| # | Decision | Yes / No | Changes | Rollback |
|---|---|---|---|---|
| I0 | Merge `claude/inventory-sync` into the release line and deploy it to EAST with `ops/deploy-east.sh`, after `seo/release-2026-11` is live | | EAST code; nothing user-visible | R0 |
| I1 | Apply `20261212100000_inventory_sync_engine.sql` to production by hand | | New `inventory_*` tables, views and functions only | R1 |
| I2 | Run the Sharetribe dry run on EAST | | One run record | none needed |
| I3 | Set `INVENTORY_SYNC_ENABLED=1` and install `prnm-inventory-sync` (disclosure in step 3) | | `inventory_listings` fills; public pages unchanged | R3 |
| I4 | Apply the EAST patch to `sharetribe.server.ts` and re-pin | | Nothing until I5 | R4 |
| I5 | Set `INVENTORY_READ_SOURCE=inventory` and restart fresh-web | | Public pages read the inventory (still Sharetribe's pools) | R5 |
| I6 | Run Sunoblack shadow reads against the live marketplace | | Sunoblack rows fill, not public | R6 |
| I7 | Switch provider and `public_provider` to Sunoblack, at the marketplace cutover | | Public pages show Sunoblack's pools and `/l/{id}` links | R7 |
| I8 | Monitor for two weeks | | nothing | R7 |
| I9 | Retire the Sharetribe mirror job (owner's decision, after every request-time read is gone) | | `synced_listings` stops refreshing | R9 |
