# Inventory sync engine

Keeps the SEO site's listing data (city pages, state hubs, home cards, listing sitemap, search) in step with
the marketplace, from either marketplace: **Sharetribe** (today) or **Sunoblack** (after the switch). The
existing Sharetribe mirror (`synced_listings`, `src/server/listing-sync.server.ts`, the hourly
`sync-sharetribe-listings-hourly` job) is untouched and keeps running until the switch is complete.

To move production from one marketplace to the other, follow [INVENTORY-SWITCH-RUNBOOK.md](INVENTORY-SWITCH-RUNBOOK.md).

## Pieces

| Piece | Where |
|---|---|
| Provider-independent listing model, error codes | `src/server/inventory/model.ts` |
| Sharetribe provider (Integration API, oldest first by `createdAt`) | `src/server/inventory/providers/sharetribe.ts` |
| Sunoblack provider (PRNM Inventory API v1, `/feeds/v1/inventory.json`) | `src/server/inventory/providers/sunoblack.ts` |
| Engine: read, prove, reconcile | `src/server/inventory/engine.ts` |
| Store: Supabase / in memory | `src/server/inventory/supabase-store.ts`, `memory-store.ts` |
| City and state from coordinates (31,824 US places, US Census) | `src/server/inventory/geo.ts`, `data/us-places.ts` (built by `scripts/build-us-places.py`) |
| Checks, exclusions, guest price, change hash | `src/server/inventory/validate.ts` |
| Settings from the environment | `src/server/inventory/settings.ts` |
| Tables, lock, run log, read-compatible view | `supabase/migrations/20261212100000_inventory_sync_engine.sql` |
| Which table public pages read | `src/lib/inventory-read-source.ts` (`INVENTORY_READ_SOURCE`) |
| Hook: one run | `GET/POST /api/public/hooks/inventory-sync?mode=full\|incremental&dryRun=1&allowDropTo=N` |
| Hook: health | `GET /api/public/hooks/inventory-status` (200 healthy, 503 stale or failing) |
| Command-line run | `scripts/inventory-sync.mjs`; bundled for Node 20 by `npm run inventory:build` into `ops/inventory/dist/run.mjs` |
| Schedule on EAST (cron, flock, stop file) | `ops/inventory/east/prnm-inventory-sync.sh`, `prnm-inventory-sync.cron` |
| Comparison queries before a switch | `ops/inventory/compare.sql` |
| Tests, benchmark | `tests/inventory-*.test.mjs`, `scripts/inventory-perf.mjs` |

## How a run works

1. **One at a time.** A run takes a lease in `inventory_sync_lock` (10 minutes, renewed while it works). A
   second run while one holds it ends as `skipped` (hook: HTTP 409; command line: exit 2). A run that dies
   leaves a lease that simply expires.
2. **Read everything first.** Every page is checked against the provider's contract (Sunoblack: version 1,
   `next`/`complete` consistent, same host, no loops; Sharetribe: keyset walk that must make progress). Each
   record is validated; duplicates collapse to one, keeping the newer of two different readings. A provider
   asking for a restart (Sunoblack 409) restarts the walk, up to 3 times. Network errors, timeouts, 5xx and 429
   are retried with backoff (4 attempts; Retry-After honoured).
3. **Prove the read is whole** before anything is written or removed:
   - more than 5% of records unreadable → `malformed`, nothing written;
   - fewer listings than the provider's own total (slack 2%, at least 5) → `incomplete`;
   - would deactivate more than 20% of the current snapshot (from at least 20), or any drop to zero →
     `reduction`, until confirmed for one run with `allowDropTo=<new count>`.
4. **Shape each listing.** City and state come from the gazetteer: the provider's city when it is a real
   place in that state within 40 km of the listing's point, else the place nearest the point, else nothing. No
   SEO guide is needed. Coordinates are stored at 0.01° (about 1 km). The guest price is checked against host
   price + 15% (`CUSTOMER_BOOKING_FEE_PCT`); a mismatch is a warning, not a block. Test and configuration
   listings (titles like "Test", "Demo", "CONFIG LISTING - DO NOT DELETE", junk such as "yo"; ids in
   `NON_PUBLIC_LISTING_IDS` or `INVENTORY_EXCLUDED_IDS`) are stored with an `exclusion_reason` and never shown.
5. **Write only what changed** (content hash), in batches of 500; then mark listings missing from the proven
   read inactive. Rows are never deleted. A listing that returns is reactivated with its first-seen date.
   If a record arrived without an id, removals are skipped for that run (it could be any listing).
6. **Log the run** in `inventory_sync_runs`: status, counts, warnings, samples, error code and message, and
   the high-water mark for the next incremental read. `inventory_sync_last_success` gives the last good run
   per provider.

A failed run of any kind leaves the last good snapshot exactly as it was.

## Settings

| Variable | Meaning | Default |
|---|---|---|
| `INVENTORY_PROVIDER` | `sharetribe` or `sunoblack` | `sharetribe` |
| `SUNOBLACK_FEED_URL` | Sunoblack feed's first page, `https://…/feeds/v1/inventory.json` | (required for sunoblack) |
| `INVENTORY_SYNC_ENABLED` | `1` lets runs write; anything else is a dry run | dry run |
| `INVENTORY_READ_SOURCE` | `inventory` makes public pages read `inventory_listings_compat` | `synced_listings` |
| `INVENTORY_EXCLUDED_IDS` | extra listing ids to keep off public pages (comma-separated) | none |
| `INVENTORY_MAX_DROP_RATIO` | drop guard | `0.2` |
| `INVENTORY_SITE_URL` | origin of old Sharetribe listing URLs | `https://www.poolrentalnearme.com` |
| `INVENTORY_STALE_HOURS` | status endpoint turns unhealthy after this | `3` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | command-line runner only | |
| `SHARETRIBE_INTEG_CLIENT_ID`, `_SECRET` | Sharetribe provider (already set for the app) | |

The sync job reads these from EAST's `.env` directly (`node --env-file`), so changing one takes effect at the
next tick with no restart. `INVENTORY_READ_SOURCE` is read by the app itself, whose environment on EAST is
pm2's: after changing it in `.env`, `pm2 restart fresh-web --update-env && pm2 save` (the procedure
`docs/HOST_LIFECYCLE.md` uses for its settings).

The database row `inventory_settings.public_provider` (`sharetribe` | `sunoblack`) decides whose rows the view
shows. Flipping it is instant and reversible.

## Reading side

`inventory_listings_compat` has exactly `synced_listings`' columns, so every reader keeps its queries; only the
table name changes, through `fromInventory(client)`. It never exposes an address or an author; excluded and
inactive listings read as `closed` / deleted, so every reader's "published and not deleted" filter keeps them
off public pages. Listing links go through `listingPath(slug, id)`: Sharetribe listings keep
`/l/{slug}/{uuid}` (their URLs today), Sunoblack listings get `/l/{id}`, the marketplace's own listing URL.

Only the service role can read or write the inventory tables (RLS on, grants revoked from `anon` and
`authenticated`), the same as `synced_listings` is read today.

## Where to run it

Production fresh-web runs on EAST (Node 20 under pm2, `docs/INFRASTRUCTURE.md`), and scheduled jobs there are
crontab entries of user `ubuntu`, not pg_cron calls to public hooks (those were retired in
`supabase/migrations/20260917000000_…`). The inventory sync follows `prnm-listing-sync`:

```sh
npm run inventory:build                                     # after each deploy; dist/ is not committed
node --env-file=.env ops/inventory/dist/run.mjs --mode=full --dry-run    # one run by hand
install -m 0750 -o ubuntu -g ubuntu ops/inventory/east/prnm-inventory-sync.sh /home/ubuntu/bin/
sudo -u ubuntu bash -c '(crontab -l 2>/dev/null; cat ops/inventory/east/prnm-inventory-sync.cron) | crontab -'
```

Stop: `touch /home/ubuntu/locks/INVENTORY_SYNC_STOP`. Remove:
`sudo -u ubuntu crontab -l | grep -v prnm-inventory-sync | sudo -u ubuntu crontab -`. Log:
`/home/ubuntu/logs/inventory-sync.log`, one line per run with the run record.

The runner has no time limit, so it also suits large inventories: a full Sunoblack read is one feed request per
15 listings, so 100,000 listings is about 6,700 requests (~100 minutes at the ~0.9 s per page measured on the
test marketplace). The hook (`/api/public/hooks/inventory-sync`) runs the same engine inside the app; use it
for a one-off run, not on a schedule.

Tested on Node 20.20.2 with the bundle, against Postgres 16 with the migration behind PostgREST and the live
test feed: an unconfirmed drop from 99,500 to 56 refused (`reduction`), the confirmed run (56 inserted, 99,500
deactivated), an incremental run (no change), a held lock (exit 2, logged as `skip`), the stop file, a dry run.

## Measured

Engine and store time, without network (`node scripts/inventory-perf.mjs`; the Postgres rows with a local
PostgREST over Postgres 16 and the migration):

| Listings | First full sync | Re-sync, no change | 1% changed, 0.5% removed | Incremental, 1% changed | Peak memory |
|---:|---:|---:|---:|---:|---:|
| 100 (memory) | 0.1 s | <0.01 s | <0.01 s | <0.01 s | 106 MB |
| 1,000 (Postgres) | 0.2 s | 0.04 s | 0.05 s | 0.03 s | 129 MB |
| 10,000 (Postgres) | 0.9 s | 0.2 s | 0.2 s | 0.1 s | 208 MB |
| 100,000 (Postgres) | 8.5 s | 3.1 s | 3.3 s | 2.3 s | 795 MB (benchmark included) |

City-page queries through the view use the `(provider, state_code, city_slug)` and `(provider, latitude,
longitude)` indexes: under 1 ms at 100,000 rows (EXPLAIN ANALYZE).

## Checks

```sh
node --test "tests/*.test.mjs"        # 202 tests; tests/inventory-*.test.mjs are the engine's
node scripts/inventory-perf.mjs       # benchmark, 100 to 100,000 listings
```

What the tests cover: a listing's life (create, price change, amenities, location edit, unpublish, republish,
rename, photos) reaching the store; API outage part-way, unexpected provider errors, empty responses, empty
responses with a total, unexpected drops and their confirmation, incomplete pagination, duplicates with
conflicting readings, unreadable records (few and many), records without ids, provider restarts (and endless
ones), interrupted writes and the next run converging, failed removals, dry runs, simultaneous jobs, held and
expired locks, incremental reads and their fallback; both providers over fake HTTP (pagination, loops,
foreign hosts, page caps, contract violations, retries, timeouts, 409/401/4xx handling, privacy); geography,
exclusions, guest price parity with the site, links and the read switch.
