// Inventory providers: the Sunoblack feed reader (PRNM Inventory API v1) and the Sharetribe Integration API
// walker, against fake HTTP. Pagination, contract checks, retries, and what is never carried across.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createSunoblackProvider,
  toListing as sunoblackListing,
} from "../src/server/inventory/providers/sunoblack.ts";
import {
  createSharetribeProvider,
  toListing as sharetribeListing,
} from "../src/server/inventory/providers/sharetribe.ts";
import { getJsonWithRetry, redact } from "../src/server/inventory/http.ts";
import { isSyncError } from "../src/server/inventory/model.ts";
import { createIntegrationGet } from "../src/server/inventory/providers/sharetribe-integration.ts";
import {
  configuredProviderName,
  syncDefaults,
  sunoblackFeedUrl,
  legacySiteUrl,
} from "../src/server/inventory/settings.ts";

const FEED = "https://market.example.test/feeds/v1/inventory.json";
const noSleep = { sleep: async () => {}, baseDelayMs: 1 };

async function collect(provider, read = {}) {
  const pages = [];
  for await (const p of provider.pages(read)) pages.push(p);
  return pages;
}
async function rejectsWith(promise, code) {
  await assert.rejects(promise, (err) => isSyncError(err) && err.code === code);
}

function record(i, extra = {}) {
  return {
    id: `pool-${i}`,
    url: `https://market.example.test/l/pool-${i}`,
    title: `Pool ${i}`,
    description: "Shaded pool",
    category: "pool",
    listingType: { key: "hourly-pool", label: "Hourly pool" },
    images: [
      {
        url: `https://cdn.example.test/${i}.jpg`,
        large: `https://cdn.example.test/${i}-l.jpg`,
        width: 640,
        height: 480,
      },
    ],
    price: {
      amountCents: 5000,
      customerCents: 5750,
      bookingFeeCents: 750,
      depositCents: 0,
      currency: "USD",
      unit: "hour",
    },
    maxGuests: 8,
    amenities: [{ key: "heated", label: "Heated" }],
    waterType: { key: "saltwater", label: "Saltwater" },
    attributes: {},
    rating: { average: 4.8, count: 12 },
    location: {
      city: "Phoenix",
      state: "Arizona",
      stateCode: "AZ",
      country: "US",
      source: "label",
      label: "Phoenix, AZ",
      lat: 33.45,
      lng: -112.07,
      approximate: true,
    },
    guides: { city: null, state: null },
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...extra,
  };
}

/** A fake fetch over a map of URL -> responses (each call takes the next response; the last one repeats). */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const queue = routes[url];
    if (!queue) return new Response("not found", { status: 404 });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    const { status = 200, body, headers } = next;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers,
    });
  };
  return { fetch, calls };
}
const page = (listings, next, extra = {}) => ({
  body: {
    version: 1,
    schema: "x",
    generatedAt: "2026-12-12T00:00:00Z",
    listings,
    next,
    complete: next === null,
    ...extra,
  },
});

// ───────────────────────────── Sunoblack ─────────────────────────────────────

test("sunoblack: follows next to the end and maps every v1 record", async () => {
  const p2 = `${FEED}?cursor=abc`;
  const { fetch, calls } = fakeFetch({
    [FEED]: [page([record(1), record(2)], p2, { total: 3 })],
    [p2]: [page([record(3)], null)],
  });
  const pages = await collect(createSunoblackProvider({ feedUrl: FEED, fetch, ...noSleep }));
  assert.equal(pages.length, 2);
  assert.equal(pages[0].total, 3);
  assert.deepEqual(
    pages.flatMap((p) => p.listings.map((l) => l.providerId)),
    ["pool-1", "pool-2", "pool-3"],
  );
  assert.deepEqual(calls, [FEED, p2]);
  const l = pages[0].listings[0];
  assert.equal(l.provider, "sunoblack");
  assert.equal(l.customerPriceCents, 5750);
  assert.equal(l.unit, "hour");
  assert.deepEqual(l.amenities, ["heated"]);
  assert.equal(l.waterType, "saltwater");
  assert.equal(l.ratingAverage, 4.8);
  assert.equal(l.reviewCount, 12);
  assert.equal(l.listingType, "hourly-pool");
  assert.deepEqual(l.images, ["https://cdn.example.test/1.jpg"]);
});

test("sunoblack: an incremental read sends since and takes the unchanged ids", async () => {
  const url = `${FEED}?since=2026-12-01T00%3A00%3A00.000Z`;
  const { fetch } = fakeFetch({
    [url]: [
      page([record(1)], null, {
        unchanged: ["pool-2", "pool-3"],
        since: "2026-12-01T00:00:00.000Z",
      }),
    ],
  });
  const pages = await collect(createSunoblackProvider({ feedUrl: FEED, fetch, ...noSleep }), {
    since: "2026-12-01T00:00:00.000Z",
  });
  assert.deepEqual(pages[0].unchanged, ["pool-2", "pool-3"]);
});

test("sunoblack: a next that loops back is incomplete, not an endless walk", async () => {
  const p2 = `${FEED}?cursor=b`;
  const { fetch } = fakeFetch({ [FEED]: [page([record(1)], p2)], [p2]: [page([record(2)], FEED)] });
  await rejectsWith(
    collect(createSunoblackProvider({ feedUrl: FEED, fetch, ...noSleep })),
    "incomplete",
  );
});

test("sunoblack: a next on another host is refused", async () => {
  const { fetch } = fakeFetch({
    [FEED]: [page([record(1)], "https://evil.example.test/feeds/v1/inventory.json?cursor=x")],
  });
  await rejectsWith(
    collect(createSunoblackProvider({ feedUrl: FEED, fetch, ...noSleep })),
    "malformed",
  );
});

test("sunoblack: more pages than the cap is incomplete", async () => {
  const routes = {};
  let url = FEED;
  for (let i = 0; i < 5; i += 1) {
    const next = `${FEED}?cursor=${i}`;
    routes[url] = [page([record(i)], next)];
    url = next;
  }
  const { fetch } = fakeFetch(routes);
  await rejectsWith(
    collect(createSunoblackProvider({ feedUrl: FEED, fetch, maxPages: 3, ...noSleep })),
    "incomplete",
  );
});

test("sunoblack: pages that break the contract are malformed", async () => {
  const cases = [
    { body: { ...page([record(1)], null).body, version: 2 } },
    { body: { version: 1, next: null, complete: true } },
    { body: { version: 1, listings: [], next: null, complete: false } },
    { body: { version: 1, listings: [], next: `${FEED}?cursor=x`, complete: true } },
    { body: { version: 1, listings: [], next: null, complete: true, unchanged: [3] } },
    { body: { version: 1, listings: [], next: null, complete: true, total: -1 } },
    { body: "<html>maintenance</html>" },
    { body: "null" },
  ];
  for (const c of cases) {
    const { fetch } = fakeFetch({ [FEED]: [c] });
    await rejectsWith(
      collect(createSunoblackProvider({ feedUrl: FEED, fetch, ...noSleep })),
      "malformed",
    );
  }
});

test("sunoblack: a record that can't be mapped is rejected with its id, not dropped silently", async () => {
  const { fetch } = fakeFetch({
    [FEED]: [page([record(1), { id: "pool-2" }, { title: "no id" }, null], null)],
  });
  const [p] = await collect(createSunoblackProvider({ feedUrl: FEED, fetch, ...noSleep }));
  assert.equal(p.listings.length, 1);
  assert.deepEqual(
    p.rejected.map((r) => r.providerId),
    ["pool-2", null, null],
  );
});

test("sunoblack: nothing private crosses over, even if a feed sent it", () => {
  const l = sunoblackListing(
    record(1, {
      seller: "user-9",
      seller_name: "Jane",
      seller_bio: "call 555",
      email: "a@b.c",
      address: "12 Elm St",
      location: { ...record(1).location, lat: 33.456789, lng: -112.074321, address: "12 Elm St" },
    }),
  );
  const json = JSON.stringify(l);
  for (const s of ["seller", "Jane", "555", "a@b.c", "Elm"])
    assert.ok(!json.includes(s), `${s} must not appear`);
  assert.equal(l.latitude, 33.46);
  assert.equal(l.longitude, -112.07);
});

test("sunoblack: 503s and timeouts are retried, then succeed", async () => {
  const retries = [];
  const { fetch, calls } = fakeFetch({
    [FEED]: [
      { status: 503, body: "busy" },
      new TypeError("fetch failed"),
      { status: 429, body: "slow down", headers: { "retry-after": "0" } },
      page([record(1)], null),
    ],
  });
  const pages = await collect(
    createSunoblackProvider({
      feedUrl: FEED,
      fetch,
      attempts: 4,
      onRetry: (r) => retries.push(r),
      ...noSleep,
    }),
  );
  assert.equal(pages[0].listings.length, 1);
  assert.equal(calls.length, 4);
  assert.deepEqual(
    retries.map((r) => r.status),
    [503, null, 429],
  );
});

test("sunoblack: a lasting outage is 'unavailable' after the last attempt", async () => {
  const { fetch, calls } = fakeFetch({ [FEED]: [{ status: 503, body: "down" }] });
  await rejectsWith(
    collect(createSunoblackProvider({ feedUrl: FEED, fetch, attempts: 3, ...noSleep })),
    "unavailable",
  );
  assert.equal(calls.length, 3);
});

test("sunoblack: 409 asks for a restart, 401/403 is configuration, other 4xx is a contract fault (no retries)", async () => {
  for (const [status, code] of [
    [409, "restart"],
    [401, "config"],
    [403, "config"],
    [400, "malformed"],
    [404, "malformed"],
  ]) {
    const { fetch, calls } = fakeFetch({ [FEED]: [{ status, body: "{}" }] });
    await rejectsWith(collect(createSunoblackProvider({ feedUrl: FEED, fetch, ...noSleep })), code);
    assert.equal(calls.length, 1, `${status} is not retried`);
  }
});

test("sunoblack: the feed address must be https", () => {
  assert.throws(
    () =>
      createSunoblackProvider({ feedUrl: "http://market.example.test/feeds/v1/inventory.json" }),
    (e) => isSyncError(e) && e.code === "config",
  );
});

test("http: a timeout is retried and reported as a timeout", async () => {
  const fetch = (url, init) =>
    new Promise((_, reject) =>
      init.signal.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      ),
    );
  await assert.rejects(
    getJsonWithRetry(FEED, { fetch, timeoutMs: 5, attempts: 2, ...noSleep }),
    (e) => isSyncError(e) && e.code === "unavailable" && /timeout after 5 ms/.test(e.message),
  );
});

test("http: logged URLs keep cursors short", () => {
  assert.equal(redact("https://a.test/x"), "https://a.test/x");
  assert.ok(redact(`https://a.test/x?cursor=${"z".repeat(200)}`).length < 80);
});

// ───────────────────────────── Sharetribe ────────────────────────────────────

function stListing(i, createdAt, extra = {}) {
  return {
    id: { uuid: `0000000${i}-aaaa-4bbb-8ccc-dddddddddddd`.slice(-36) },
    type: "listing",
    attributes: {
      title: `Sunny pool ${i}`,
      description: "Big pool",
      createdAt,
      state: "published",
      deleted: false,
      price: { amount: 4500, currency: "USD" },
      geolocation: { lat: 33.501234, lng: -112.056789 },
      publicData: {
        address: { formatted: `${100 + i} N Central Ave, Phoenix, AZ 85004, USA`, country: "US" },
        capacity: 8,
        poolAmenities: ["heated", "wifi"],
        water_type: "saltwater",
        category: "pool",
      },
      ...extra,
    },
    relationships: {
      images: { data: [{ id: { uuid: `img-${i}` } }] },
      author: { data: { id: { uuid: "author-secret" } } },
    },
  };
}
const stImage = (i) => ({
  id: { uuid: `img-${i}` },
  type: "image",
  attributes: {
    variants: { "landscape-crop2x": { url: `https://sharetribe.imgix.test/${i}.jpg` } },
  },
});

/** A fake Integration API: published listings sorted oldest first, createdAtStart inclusive, page 1 only. */
function fakeIntegration(all, { failFirst = 0, error = "[503] Service Unavailable" } = {}) {
  const calls = [];
  let fails = failFirst;
  const get = async (path, q) => {
    calls.push({ path, ...q });
    if (fails > 0) {
      fails -= 1;
      throw new Error(`Sharetribe /listings/query ${error}`);
    }
    const sorted = [...all].sort((a, b) =>
      a.attributes.createdAt.localeCompare(b.attributes.createdAt),
    );
    const from = q.createdAtStart
      ? sorted.filter((l) => l.attributes.createdAt >= q.createdAtStart)
      : sorted;
    const data = from.slice(0, q.perPage);
    return {
      data,
      included: data.map((_, k) => stImage(all.indexOf(data[k]) + 1)),
      meta: { totalItems: all.length, page: 1, perPage: q.perPage },
    };
  };
  return { get, calls };
}

test("sharetribe: walks oldest first by createdAt, skips the boundary repeat, and reports the total", async () => {
  const all = Array.from({ length: 7 }, (_, k) =>
    stListing(k + 1, `2026-01-0${k + 1}T00:00:00.000Z`),
  );
  const { get, calls } = fakeIntegration(all);
  const pages = await collect(
    createSharetribeProvider({
      get,
      siteUrl: "https://www.poolrentalnearme.com",
      feePct: 15,
      perPage: 3,
      ...noSleep,
    }),
  );
  const ids = pages.flatMap((p) => p.listings.map((l) => l.providerId));
  assert.equal(ids.length, 7);
  assert.equal(new Set(ids).size, 7);
  assert.equal(pages[0].total, 7);
  assert.ok(
    calls.every((c) => c.states === "published" && c.sort === "-createdAt" && c.page === 1),
  );
  assert.equal(calls[1].createdAtStart, "2026-01-03T00:00:00.000Z");
});

test("sharetribe: a full page of listings already read is incomplete, not a silent stop", async () => {
  const all = Array.from({ length: 6 }, (_, k) => stListing(k + 1, "2026-01-01T00:00:00.000Z"));
  const { get } = fakeIntegration(all);
  await rejectsWith(
    collect(
      createSharetribeProvider({
        get,
        siteUrl: "https://x.test",
        feePct: 15,
        perPage: 3,
        ...noSleep,
      }),
    ),
    "incomplete",
  );
});

test("sharetribe: 5xx is retried; 401 is configuration", async () => {
  const all = [stListing(1, "2026-01-01T00:00:00.000Z")];
  const ok = fakeIntegration(all, { failFirst: 2 });
  const pages = await collect(
    createSharetribeProvider({ get: ok.get, siteUrl: "https://x.test", feePct: 15, ...noSleep }),
  );
  assert.equal(pages[0].listings.length, 1);
  assert.equal(ok.calls.length, 3);
  const denied = fakeIntegration(all, { failFirst: 1, error: "[401] Unauthorized" });
  await rejectsWith(
    collect(
      createSharetribeProvider({
        get: denied.get,
        siteUrl: "https://x.test",
        feePct: 15,
        ...noSleep,
      }),
    ),
    "config",
  );
});

test("sharetribe: keeps today's URL, reads the city from the address without storing it, rounds the point", () => {
  const l = sharetribeListing(stListing(1, "2026-01-01T00:00:00.000Z"), [stImage(1)], {
    siteUrl: "https://www.poolrentalnearme.com",
    feePct: 15,
  });
  assert.equal(l.slug, "sunny-pool-1-00000001");
  assert.equal(l.url, `https://www.poolrentalnearme.com/l/sunny-pool-1-00000001/${l.providerId}`);
  assert.equal(l.city, "Phoenix");
  assert.equal(l.stateCode, "AZ");
  assert.equal(l.locationSource, "address");
  assert.equal(l.latitude, 33.5);
  assert.equal(l.longitude, -112.06);
  assert.equal(l.customerPriceCents, 5175);
  assert.deepEqual(l.amenities, ["heated", "wifi"]);
  assert.equal(l.maxGuests, 8);
  assert.deepEqual(l.images, ["https://sharetribe.imgix.test/1.jpg"]);
  const json = JSON.stringify(l);
  assert.ok(
    !json.includes("Central Ave") && !json.includes("85004") && !json.includes("author-secret"),
  );
});

test("sharetribe: a closed listing in a page is skipped, not stored", async () => {
  const all = [
    stListing(1, "2026-01-01T00:00:00.000Z"),
    stListing(2, "2026-01-02T00:00:00.000Z", { state: "closed" }),
  ];
  const { get } = fakeIntegration(all);
  const pages = await collect(
    createSharetribeProvider({ get, siteUrl: "https://x.test", feePct: 15, ...noSleep }),
  );
  assert.equal(pages[0].listings.length, 1);
});

// ───────────────────────────── runner wiring ─────────────────────────────────

test("runner: the Integration API client caches its token and fails in the shape retries understand", async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push(url);
    if (url.endsWith("/v1/auth/token"))
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), {
        status: 200,
      });
    if (url.includes("page=2")) return new Response("busy", { status: 503 });
    assert.equal(init.headers.Authorization, "Bearer tok");
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  const get = createIntegrationGet({ clientId: "id", clientSecret: "secret", fetch });
  assert.deepEqual(
    await get("/listings/query", { states: "published", page: 1, createdAtStart: undefined }),
    { data: [] },
  );
  await get("/listings/query", { page: 1 });
  assert.equal(
    calls.filter((u) => u.endsWith("/auth/token")).length,
    1,
    "one token for many calls",
  );
  assert.ok(!calls.some((u) => u.includes("createdAtStart")), "empty parameters are left out");
  await assert.rejects(get("/listings/query", { page: 2 }), /\[503\]/);
});

test("settings: provider choice, feed address, drop guard and dry-run default come from the environment", () => {
  assert.equal(configuredProviderName({}), "sharetribe");
  assert.equal(configuredProviderName({ INVENTORY_PROVIDER: " Sunoblack " }), "sunoblack");
  assert.throws(
    () => configuredProviderName({ INVENTORY_PROVIDER: "airbnb" }),
    (e) => isSyncError(e) && e.code === "config",
  );
  assert.throws(
    () => sunoblackFeedUrl({}),
    (e) => isSyncError(e) && e.code === "config",
  );
  assert.equal(legacySiteUrl({}), "https://www.poolrentalnearme.com");
  const fixed = { nonPublicIds: ["ABC"], feePct: 15 };
  const d = syncDefaults({}, fixed);
  assert.equal(d.dryRun, true, "nothing is written until INVENTORY_SYNC_ENABLED=1");
  assert.equal(d.maxDropRatio, 0.2);
  assert.ok(d.excludedIds.has("abc"));
  const e = syncDefaults(
    {
      INVENTORY_SYNC_ENABLED: "1",
      INVENTORY_MAX_DROP_RATIO: "0.35",
      INVENTORY_EXCLUDED_IDS: "x, Y",
    },
    fixed,
  );
  assert.equal(e.dryRun, false);
  assert.equal(e.maxDropRatio, 0.35);
  assert.ok(e.excludedIds.has("y"));
  assert.equal(
    syncDefaults({ INVENTORY_MAX_DROP_RATIO: "5" }, fixed).maxDropRatio,
    0.2,
    "nonsense falls back to the default",
  );
});
