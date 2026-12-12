# EAST-only patch: `src/server/sharetribe.server.ts`

`src/server/sharetribe.server.ts` is one of the five EAST-only files (`ops/seo-repairs-2026-11/RELEASE.md`):
EAST's copy differs from the repo, and no branch may change it. So the inventory branch leaves it alone, and
this is the one change it needs there, made by hand on EAST by whoever holds EAST access, at step 4 of
[INVENTORY-SWITCH-RUNBOOK.md](../../../docs/INVENTORY-SWITCH-RUNBOOK.md), and pinned again afterwards
(`/home/ubuntu/fresh-web.east-only.sha256`, as `ops/deploy-east.sh` requires).

Until it is made, the search results inside `searchListings` (state hubs, search pages) keep reading
`synced_listings`, the Sharetribe mirror, while every other public reader follows `INVENTORY_READ_SOURCE`.
That is harmless while Sharetribe runs, but it must be done before Sharetribe's API is turned off.

## The change

In `searchSyncedListings` (the Supabase path of `searchListings`), read listings through the switch and
build links with the shared helper:

```ts
// with the other imports
import { fromInventory, listingPath } from "@/lib/inventory-read-source";

// in searchSyncedListings
-    let query = supabaseAdmin
-      .from("synced_listings")
+    let query = fromInventory(supabaseAdmin)
       .select("sharetribe_id, slug, title, …", { count: "exact" })

// where each row becomes a result
-        url: `/l/${row.slug}/${row.sharetribe_id}`,
+        url: listingPath(row.slug, row.sharetribe_id),
```

`fromInventory` returns `synced_listings` unless `INVENTORY_READ_SOURCE=inventory`, so the patch changes
nothing until the switch. `listingPath` keeps `/l/{slug}/{uuid}` for Sharetribe ids and gives `/l/{id}` for
Sunoblack ids.

## Two more lines worth adding while the file is open

- **Timeouts on Sharetribe calls.** The Integration API token fetch and `integGet` have no timeout, so a
  Sharetribe host that hangs (as it may while being shut down) hangs the page render. Pass
  `signal: AbortSignal.timeout(10_000)` to both `fetch` calls.
- **The direct Sharetribe path of `searchListings`** (used when no mirror filter applies) has no test or
  config filter and no state filter: it is why the Texas hub shows cards from every state, including
  "CONFIG LISTING - DO NOT DELETE". Branch `claude/migration-prep` filters configuration listings out of the
  hub's results in the repo. The state filter is prepared, not made (`docs/MIGRATION-PREP.md` on that branch,
  "State hubs show listings from every state"): it needs the owner's sign-off. After the switch this path must
  not be reached at all.

## Before making it

```sh
cp src/server/sharetribe.server.ts /home/ubuntu/sharetribe.server.ts.before-inventory
grep sharetribe.server.ts /home/ubuntu/fresh-web.east-only.sha256 > /home/ubuntu/sharetribe.server.ts.pin-before-inventory
```

## Check after making it

```sh
sha256sum src/server/sharetribe.server.ts      # record the new pin
git diff --stat                                # only the five pinned files may be dirty
npm run build && pm2 restart fresh-web         # through ops/deploy-east.sh, as every EAST deploy
curl -s https://www.poolrentalnearme.com/p/pool-rentals-texas | grep -c '/l/'    # cards still present
```

## Undo (runbook R4)

```sh
cp /home/ubuntu/sharetribe.server.ts.before-inventory src/server/sharetribe.server.ts
# put the saved line back into /home/ubuntu/fresh-web.east-only.sha256 in place of the new one
sha256sum -c /home/ubuntu/sharetribe.server.ts.pin-before-inventory    # OK
```

Then redeploy through `ops/deploy-east.sh`.
