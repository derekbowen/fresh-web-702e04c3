// Shared fixtures for the inventory sync tests (tests/inventory-*.test.mjs). Not a test file itself.
import { SyncError } from "../src/server/inventory/model.ts";

/** US places to put fake listings in: [city, state, lat, lng]. */
export const PLACES = [
  ["Phoenix", "AZ", 33.45, -112.07],
  ["Tucson", "AZ", 32.22, -110.97],
  ["Austin", "TX", 30.27, -97.74],
  ["Houston", "TX", 29.76, -95.37],
  ["Miami", "FL", 25.76, -80.19],
  ["Orlando", "FL", 28.54, -81.38],
  ["Las Vegas", "NV", 36.17, -115.14],
  ["San Diego", "CA", 32.72, -117.16],
  ["Atlanta", "GA", 33.75, -84.39],
  ["Nashville", "TN", 36.16, -86.78],
];

/** One provider-independent listing, as a provider would hand it to the engine. */
export function listing(i, overrides = {}) {
  const [city, stateCode, lat, lng] = PLACES[i % PLACES.length];
  const amount = 4000 + (i % 50) * 100;
  return {
    provider: "sunoblack",
    providerId: `pool-${String(i).padStart(6, "0")}`,
    slug: null,
    url: `https://example.test/l/pool-${i}`,
    title: `Backyard pool ${i} in ${city}`,
    description: "A private pool with shade and loungers.",
    category: "pool",
    listingType: "hourly-pool",
    images: [`https://img.example.test/${i}.jpg`],
    priceAmountCents: amount,
    customerPriceCents: amount + Math.floor((amount * 15 + 50) / 100),
    currency: "USD",
    unit: "hour",
    maxGuests: 10,
    amenities: ["heated"],
    waterType: "chlorine",
    ratingAverage: null,
    reviewCount: 0,
    city,
    stateCode,
    country: "US",
    locationSource: "label",
    latitude: lat,
    longitude: lng,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

export function listings(n, start = 0) {
  return Array.from({ length: n }, (_, k) => listing(start + k));
}

/**
 * A provider over a fixed list, in pages. Options:
 *   perPage, total (reported on page 1; default = listings.length), failAt (throw before yielding that page,
 *   1-based), failWith (the error), unchanged (ids reported unchanged on an incremental read), incremental,
 *   restarts (throw SyncError "restart" this many times before a clean walk), rejected (added to page 1).
 */
export function fakeProvider(items, opts = {}) {
  const perPage = opts.perPage ?? 100;
  let restartsLeft = opts.restarts ?? 0;
  const calls = [];
  return {
    name: opts.name ?? "sunoblack",
    incremental: opts.incremental ?? false,
    calls,
    async *pages(read = {}) {
      calls.push(read);
      const pageCount = Math.max(1, Math.ceil(items.length / perPage));
      for (let p = 1; p <= pageCount; p += 1) {
        if (restartsLeft > 0 && p === 2) {
          restartsLeft -= 1;
          throw new SyncError("restart", "inventory changed under the cursor");
        }
        if (opts.failAt === p)
          throw opts.failWith ?? new SyncError("unavailable", "upstream 503 after retries");
        const page = {
          listings: items.slice((p - 1) * perPage, p * perPage),
          unchanged: p === 1 && read.since ? (opts.unchanged ?? []) : [],
          rejected: p === 1 ? (opts.rejected ?? []) : [],
        };
        if (p === 1) page.total = opts.total ?? items.length + (opts.rejected?.length ?? 0);
        yield page;
      }
    },
  };
}

export const quiet = { resolveGeo: false, feePct: 15 };
