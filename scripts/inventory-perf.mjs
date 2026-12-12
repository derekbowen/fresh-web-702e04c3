#!/usr/bin/env node
// Inventory sync benchmark: 100, 1,000, 10,000 and 100,000 listings through the real engine and the real
// Sunoblack feed reader (15 listings a page, as the live feed serves them, over an in-process fake fetch, so
// the numbers are the engine's own cost without network time).
//
//   node scripts/inventory-perf.mjs                 # memory store, all four sizes
//   node scripts/inventory-perf.mjs 1000 10000      # chosen sizes
//
// Against a real database instead (a local or staging PostgREST with the inventory migration applied; never
// production):
//   INVENTORY_PERF_POSTGREST_URL=http://127.0.0.1:54397 INVENTORY_PERF_POSTGREST_JWT=<service-role JWT> \
//     node scripts/inventory-perf.mjs 10000
//
// Per size it times: the first full sync (everything inserted), a re-sync with nothing changed (nothing
// written), a re-sync with 1% changed and 0.5% removed, and an incremental read of the same change.
import { runInventorySync } from "../src/server/inventory/engine.ts";
import { MemoryStore } from "../src/server/inventory/memory-store.ts";
import { createSupabaseStore } from "../src/server/inventory/supabase-store.ts";
import { createSunoblackProvider } from "../src/server/inventory/providers/sunoblack.ts";

const FEED = "https://perf.example.test/feeds/v1/inventory.json";
const PER_PAGE = 15;
const sizes = process.argv
  .slice(2)
  .map(Number)
  .filter((n) => n > 0);
const SIZES = sizes.length ? sizes : [100, 1_000, 10_000, 100_000];
const pgUrl = process.env.INVENTORY_PERF_POSTGREST_URL;
const pgJwt = process.env.INVENTORY_PERF_POSTGREST_JWT;

const CITIES = [
  ["Phoenix", "AZ", 33.45, -112.07],
  ["Austin", "TX", 30.27, -97.74],
  ["Miami", "FL", 25.76, -80.19],
  ["San Diego", "CA", 32.72, -117.16],
  ["Atlanta", "GA", 33.75, -84.39],
  ["Las Vegas", "NV", 36.17, -115.14],
  ["Nashville", "TN", 36.16, -86.78],
  ["Denver", "CO", 39.74, -104.99],
];

function record(i, version = 0) {
  const [city, stateCode, lat, lng] = CITIES[i % CITIES.length];
  const amount = 3000 + (i % 70) * 100 + version * 100;
  return {
    id: `pool-${i}`,
    url: `https://perf.example.test/l/pool-${i}`,
    title: `Backyard pool ${i}`,
    description: "Private pool with loungers, shade and a grill.",
    category: "pool",
    listingType: { key: "hourly-pool", label: "Hourly pool" },
    images: [{ url: `https://cdn.perf.example.test/${i}.jpg`, width: 640, height: 480 }],
    price: {
      amountCents: amount,
      customerCents: amount + Math.floor((amount * 15 + 50) / 100),
      currency: "USD",
      unit: "hour",
    },
    maxGuests: 6 + (i % 10),
    amenities: [{ key: "heated" }, ...(i % 3 === 0 ? [{ key: "wifi" }] : [])],
    waterType: { key: i % 2 ? "saltwater" : "chlorine" },
    rating: { average: i % 5 === 0 ? 4.7 : null, count: i % 5 === 0 ? 3 : 0 },
    location: {
      city,
      stateCode,
      country: "US",
      source: "label",
      lat: Math.round((lat + ((i % 40) - 20) / 200) * 100) / 100,
      lng: Math.round((lng + ((i % 30) - 15) / 200) * 100) / 100,
    },
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: version
      ? `2026-12-${String(10 + version).padStart(2, "0")}T00:00:00.000Z`
      : "2026-12-01T00:00:00.000Z",
  };
}

/** A fake feed over a record list, paged and cursor-linked exactly like /feeds/v1/inventory.json. */
function feed(records) {
  let requests = 0;
  const fetch = async (url) => {
    requests += 1;
    const u = new URL(url);
    const start = Number(u.searchParams.get("cursor") ?? 0);
    const since = u.searchParams.get("since");
    const slice = records.slice(start, start + PER_PAGE);
    const listings = since ? slice.filter((r) => r.updatedAt > since) : slice;
    const unchanged = since
      ? slice.filter((r) => r.updatedAt <= since).map((r) => r.id)
      : undefined;
    const nextStart = start + PER_PAGE;
    const next =
      nextStart < records.length
        ? `${FEED}?cursor=${nextStart}${since ? `&since=${encodeURIComponent(since)}` : ""}`
        : null;
    const body = {
      version: 1,
      listings,
      ...(unchanged ? { unchanged } : {}),
      ...(start === 0 ? { total: records.length } : {}),
      next,
      complete: next === null,
    };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetch, requests: () => requests };
}

async function makeStore() {
  if (!pgUrl) return { store: new MemoryStore(), kind: "memory" };
  const { PostgrestClient } = await import("@supabase/postgrest-js");
  const db = new PostgrestClient(pgUrl, { headers: { Authorization: `Bearer ${pgJwt}` } });
  const { error } = await db.from("inventory_listings").delete().eq("provider", "sunoblack");
  if (error) throw new Error(`clearing the benchmark rows: ${error.message}`);
  return { store: createSupabaseStore(db), kind: "postgrest" };
}

const mb = () => Math.round(process.memoryUsage().rss / 1048576);
const rows = [];

for (const n of SIZES) {
  const { store, kind } = await makeStore();
  let records = Array.from({ length: n }, (_, i) => record(i));
  const step = async (label, recs, mode = "full", extra = {}) => {
    const f = feed(recs);
    const provider = createSunoblackProvider({ feedUrl: FEED, fetch: f.fetch, maxPages: 20_000 });
    const t = performance.now();
    const run = await runInventorySync({
      provider,
      store,
      feePct: 15,
      mode,
      batchSize: 500,
      ...extra,
    });
    const ms = Math.round(performance.now() - t);
    if (run.status !== "success" && run.status !== "success_with_warnings")
      throw new Error(`${n} ${label}: ${run.status} ${run.errorCode} ${run.errorMessage}`);
    rows.push({
      store: kind,
      listings: n,
      step: label,
      ms,
      perSec: Math.round((n / ms) * 1000),
      feedRequests: f.requests(),
      inserted: run.inserted,
      updated: run.updated,
      deactivated: run.deactivated,
      rssMb: mb(),
    });
  };
  await step("first full sync", records);
  await step("re-sync, no change", records);
  const changed = records
    .map((r, i) => (i % 100 === 7 ? record(i, 1) : r))
    .filter((_, i) => i % 200 !== 3);
  await step("1% changed, 0.5% removed", changed);
  records = changed.map((r, i) => (i % 100 === 11 ? record(Number(r.id.slice(5)), 2) : r));
  await step("incremental, 1% changed", records, "incremental");
}

console.table(rows);
const big = rows.filter((r) => r.step === "first full sync").at(-1);
if (big) {
  const pages = Math.ceil(big.listings / PER_PAGE);
  console.log(
    `\nLive feed at ${PER_PAGE} listings a request: ${big.listings.toLocaleString()} listings is ${pages.toLocaleString()} requests.`,
  );
  console.log(
    `At the ~0.9 s a page measured on the test marketplace, one full read takes ~${Math.round((pages * 0.9) / 60)} min of network time; incremental reads cost the same number of requests (the feed walks its whole index).`,
  );
}
