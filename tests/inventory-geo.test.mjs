// Geography (a city and state for every US listing, with or without an SEO guide), exclusions, prices, links,
// the read switch, and the privacy of what the store writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  loadGazetteer,
  resolveLocation,
  nearestPlace,
  parseUsAddress,
  roundCoord,
  cityKey,
  stateCodeOf,
} from "../src/server/inventory/geo.ts";
import {
  exclusionReason,
  expectedCustomerCents,
  validateListing,
  contentHash,
} from "../src/server/inventory/validate.ts";
import { listingRow } from "../src/server/inventory/supabase-store.ts";
import { listingPath } from "../src/lib/listing-path.ts";
import { inventoryReadSource } from "../src/lib/inventory-read-source.ts";
import { allInCents } from "../src/lib/pricing.ts";
import { listing } from "./inventory-fixtures.mjs";

const g = await loadGazetteer();
const at = (city, stateCode, lat, lng, source = "label") =>
  resolveLocation(g, { city, stateCode, country: "US", lat, lng, source });

test("geo: the gazetteer covers the country (every state, tens of thousands of places)", () => {
  assert.ok(g.byName.size > 30_000);
  const states = new Set([...g.byName.keys()].map((k) => k.split("|")[1]));
  for (const st of ["AZ", "TX", "FL", "CA", "NY", "HI", "AK", "DC"]) assert.ok(states.has(st), st);
});

test("geo: a named city near its point stands, in the gazetteer's spelling", () => {
  assert.deepEqual(at("phoenix", "AZ", 33.45, -112.07), {
    city: "Phoenix",
    stateCode: "AZ",
    country: "US",
    source: "label",
  });
  assert.equal(at("Scottsdale", "Arizona", 33.49, -111.93).city, "Scottsdale");
});

test("geo: a named city far from the point loses to the point", () => {
  const r = at("Albany", "NY", 31.58, -84.16); // the point is Albany, Georgia
  assert.equal(r.stateCode, "GA");
  assert.equal(r.source, "coordinates");
});

test("geo: a point alone gives a city and state (no guide needed)", () => {
  const r = at(null, null, 29.79, -95.82); // Katy, TX
  assert.equal(r.stateCode, "TX");
  assert.ok(r.city);
  assert.equal(r.source, "coordinates");
  const miami = at(null, null, 25.76, -80.19);
  assert.deepEqual([miami.city, miami.stateCode], ["Miami", "FL"]);
});

test("geo: a point outside the US claims no US city or state", () => {
  const r = resolveLocation(g, {
    city: "Rotterdam",
    stateCode: null,
    country: "NL",
    lat: 51.92,
    lng: 4.48,
    source: "label",
  });
  assert.deepEqual([r.city, r.stateCode, r.country], [null, null, "NL"]);
});

test("geo: with no point, a named city and state stand; a state alone is kept", () => {
  assert.deepEqual(
    [at("Houston", "TX", null, null).city, at("Houston", "TX", null, null).stateCode],
    ["Houston", "TX"],
  );
  assert.deepEqual(
    [at(null, "Texas", null, null).city, at(null, "Texas", null, null).stateCode],
    [null, "TX"],
  );
});

test("geo: nearest place is quick enough for 100k listings", () => {
  const t = Date.now();
  for (let i = 0; i < 10_000; i += 1) nearestPlace(g, 25 + (i % 230) / 10, -124 + (i % 570) / 10);
  assert.ok(Date.now() - t < 3_000, `10k lookups took ${Date.now() - t} ms`);
});

test("geo: US addresses parse to city and state; state names map to codes", () => {
  assert.deepEqual(parseUsAddress("123 Main St, Katy, TX 77494, USA"), {
    city: "Katy",
    stateCode: "TX",
  });
  assert.deepEqual(parseUsAddress("Phoenix, Arizona"), { city: "Phoenix", stateCode: "AZ" });
  assert.equal(stateCodeOf("new york"), "NY");
  assert.equal(stateCodeOf("Narnia"), undefined);
});

test("geo: the city key is the one city pages match on", () => {
  assert.equal(cityKey("St. Louis"), "st-louis");
  assert.equal(cityKey("Riverside, CA"), "riverside-ca");
  assert.equal(cityKey(""), null);
});

test("coordinates are stored at 0.01° and pass the database's rounding check", () => {
  for (let i = 0; i < 5_000; i += 1) {
    const v = roundCoord(-180 + Math.random() * 360);
    assert.equal(Number(v.toFixed(2)), v);
  }
  assert.equal(roundCoord(33.456789), 33.46);
  assert.equal(roundCoord("33.4"), null);
});

test("exclusions: test, demo, configuration and junk titles stay off public pages", () => {
  const ex = (title, ids) => exclusionReason(listing(1, { title }), ids);
  assert.equal(ex("Test pool please ignore"), "test_listing");
  assert.equal(ex("Demo listing"), "test_listing");
  assert.equal(ex("Config listing - do not delete"), "config_listing");
  assert.equal(ex("tttttt"), "test_listing");
  assert.equal(ex("yo"), "test_listing");
  assert.equal(ex("Resort-style saltwater pool"), null);
  assert.equal(ex("Testament Pool Club"), null, "a word that only starts with test is fine");
  assert.equal(exclusionReason(listing(1), new Set(["pool-000001"])), "excluded_id");
});

test("prices: the guest price is the same arithmetic as the site and checkout", () => {
  for (const cents of [1, 99, 3890, 4500, 5000, 12_345, 99_999])
    assert.equal(expectedCustomerCents(cents, 15), allInCents(cents));
  assert.equal(expectedCustomerCents(3890, 15), 4474);
});

test("validation: bad records are named, good ones pass", () => {
  assert.deepEqual(validateListing(listing(1)), []);
  assert.deepEqual(
    validateListing(
      listing(1, { currency: "usd", latitude: 95, longitude: null, images: ["ftp://x"] }),
    ).sort(),
    ["currency", "half a point", "images", "latitude"].sort(),
  );
  assert.ok(
    validateListing(listing(1, { customerPriceCents: 10, priceAmountCents: 100 })).includes(
      "customerPriceCents<priceAmountCents",
    ),
  );
});

test("the change hash sees every shown field and nothing else", () => {
  const a = listing(1);
  assert.equal(contentHash(a), contentHash({ ...a }));
  for (const [k, v] of Object.entries({
    title: "x",
    amenities: ["wifi"],
    priceAmountCents: 1,
    latitude: 1,
    city: "Mesa",
    images: [],
    maxGuests: 3,
  })) {
    assert.notEqual(contentHash(a), contentHash({ ...a, [k]: v }), k);
  }
});

test("privacy: a stored row has no address, author or contact field", () => {
  const r = listingRow(
    { ...listing(1), hash: "h", exclusion: null },
    "run-1",
    "2026-12-12T00:00:00.000Z",
  );
  for (const k of Object.keys(r)) assert.doesNotMatch(k, /address|author|seller|email|phone|host/);
  assert.equal(r.city_slug, "tucson");
  assert.equal(r.primary_image_url, "https://img.example.test/1.jpg");
});

test("links: Sharetribe listings keep /l/{slug}/{uuid}; other ids get /l/{id}", () => {
  const uuid = "5f8e3c1a-1234-4abc-9def-0123456789ab";
  assert.equal(listingPath("sunny-pool-5f8e3c1a", uuid), `/l/sunny-pool-5f8e3c1a/${uuid}`);
  assert.equal(listingPath(null, "pool-3b3f3d"), "/l/pool-3b3f3d");
  assert.equal(listingPath("x", "a b/c"), "/l/a%20b%2Fc");
});

test("read switch: synced_listings unless INVENTORY_READ_SOURCE=inventory", () => {
  assert.equal(inventoryReadSource({}), "synced_listings");
  assert.equal(
    inventoryReadSource({ INVENTORY_READ_SOURCE: "synced_listings" }),
    "synced_listings",
  );
  assert.equal(
    inventoryReadSource({ INVENTORY_READ_SOURCE: " Inventory " }),
    "inventory_listings_compat",
  );
  assert.equal(inventoryReadSource({ INVENTORY_READ_SOURCE: "anything-else" }), "synced_listings");
});
