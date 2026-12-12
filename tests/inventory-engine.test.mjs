// The inventory sync engine: a listing's whole life reaching the store the SEO engine reads, and every failure
// the brief names (API failures, empty responses, duplicates, bad pagination, interrupted syncs, unexpected
// reductions, simultaneous jobs) leaving the last good snapshot in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runInventorySync } from "../src/server/inventory/engine.ts";
import { MemoryStore } from "../src/server/inventory/memory-store.ts";
import { SyncError } from "../src/server/inventory/model.ts";
import { fakeProvider, listing, listings, quiet } from "./inventory-fixtures.mjs";

const sync = (store, items, opts = {}, syncOpts = {}) =>
  runInventorySync({ provider: fakeProvider(items, opts), store, ...quiet, ...syncOpts });
const publicIds = (store) =>
  store
    .publicRows("sunoblack")
    .map((r) => r.providerId)
    .sort();
const row = (store, id) => store.rows.get(`sunoblack|${id}`);

// ───────────────────────────── lifecycle ─────────────────────────────────────

test("lifecycle: create, price, amenities, location, unpublish, republish all reach the store", async () => {
  const store = new MemoryStore();
  const base = listings(5);
  const id = base[0].providerId;

  // create
  let run = await sync(store, base, {}, { resolveGeo: true });
  assert.equal(run.status, "success");
  assert.equal(run.inserted, 5);
  assert.deepEqual(publicIds(store), base.map((l) => l.providerId).sort());
  const firstSeen = row(store, id).firstSeenAt;

  // price change: host price and guest price move together; only that listing is written
  const priced = base.map((l, i) =>
    i === 0
      ? {
          ...l,
          priceAmountCents: 9000,
          customerPriceCents: 10350,
          updatedAt: "2026-12-02T00:00:00.000Z",
        }
      : l,
  );
  const writesBefore = store.writes.upserts;
  run = await sync(store, priced, {}, { resolveGeo: true });
  assert.equal(run.updated, 1);
  assert.equal(store.writes.upserts - writesBefore, 1, "unchanged listings are not rewritten");
  assert.equal(row(store, id).priceAmountCents, 9000);
  assert.equal(row(store, id).customerPriceCents, 10350);
  assert.equal(run.priceMismatches, 0);

  // amenities change
  const amenitied = priced.map((l, i) =>
    i === 0 ? { ...l, amenities: ["heated", "wifi", "deep_end"] } : l,
  );
  run = await sync(store, amenitied, {}, { resolveGeo: true });
  assert.equal(run.updated, 1);
  assert.deepEqual(row(store, id).amenities, ["heated", "wifi", "deep_end"]);

  // location edit: Phoenix -> Tucson; the city follows (city pages read city + state)
  const moved = amenitied.map((l, i) =>
    i === 0 ? { ...l, city: "Tucson", stateCode: "AZ", latitude: 32.22, longitude: -110.97 } : l,
  );
  run = await sync(store, moved, {}, { resolveGeo: true });
  assert.equal(run.updated, 1);
  assert.equal(row(store, id).city, "Tucson");
  assert.equal(row(store, id).stateCode, "AZ");

  // unpublish: gone from a complete read -> inactive, kept (never deleted), off public pages
  run = await sync(store, moved.slice(1), {}, { resolveGeo: true });
  assert.equal(run.status, "success");
  assert.equal(run.deactivated, 1);
  assert.ok(row(store, id), "the row is kept");
  assert.equal(row(store, id).active, false);
  assert.ok(!publicIds(store).includes(id));

  // republish: back, same first-seen date
  run = await sync(store, moved, {}, { resolveGeo: true });
  assert.equal(run.reactivated, 1);
  assert.equal(row(store, id).active, true);
  assert.equal(row(store, id).firstSeenAt, firstSeen);
  assert.ok(publicIds(store).includes(id));
});

test("lifecycle: a rename and a new photo are changes; a re-read with nothing new writes nothing", async () => {
  const store = new MemoryStore();
  const base = listings(3);
  await sync(store, base);
  const edited = base.map((l, i) =>
    i === 1
      ? {
          ...l,
          title: "Saltwater pool with cabana",
          images: [...l.images, "https://img.example.test/extra.jpg"],
        }
      : l,
  );
  let run = await sync(store, edited);
  assert.equal(run.updated, 1);
  assert.equal(row(store, base[1].providerId).title, "Saltwater pool with cabana");
  const writes = store.writes.upserts;
  run = await sync(store, edited);
  assert.equal(run.status, "success");
  assert.equal(run.inserted + run.updated + run.reactivated + run.deactivated, 0);
  assert.equal(store.writes.upserts, writes);
});

test("test and configuration listings are stored but never public, and never count as missing", async () => {
  const store = new MemoryStore();
  const items = [
    ...listings(4),
    listing(90, { title: "Test listing" }),
    listing(91, { title: "Config listing do not delete" }),
    listing(92, { title: "yo" }),
  ];
  const run = await sync(
    store,
    items,
    {},
    { excludedIds: new Set([items[0].providerId.toLowerCase()]) },
  );
  assert.equal(run.status, "success");
  assert.equal(run.excluded, 4);
  assert.deepEqual(
    publicIds(store),
    items
      .slice(1, 4)
      .map((l) => l.providerId)
      .sort(),
  );
  assert.equal(row(store, items[4].providerId).exclusion, "test_listing");
  assert.equal(row(store, items[5].providerId).exclusion, "config_listing");
  assert.equal(row(store, items[0].providerId).exclusion, "excluded_id");
  const again = await sync(store, items);
  assert.equal(again.deactivated, 0);
});

test("a guest price that isn't host price + fee is flagged, not hidden", async () => {
  const store = new MemoryStore();
  const run = await sync(store, [
    listing(1, { priceAmountCents: 5000, customerPriceCents: 5500 }),
    ...listings(3, 2),
  ]);
  assert.equal(run.status, "success_with_warnings");
  assert.equal(run.priceMismatches, 1);
  assert.match(run.warnings.join(" "), /guest price/);
  assert.equal(store.publicRows("sunoblack").length, 4);
});

// ───────────────────────────── failures ──────────────────────────────────────

async function seeded(n = 40) {
  const store = new MemoryStore();
  const items = listings(n);
  const run = await sync(store, items, { perPage: 10 });
  assert.equal(run.status, "success");
  return { store, items };
}

function assertSnapshotKept(store, items) {
  assert.equal(store.publicRows("sunoblack").length, items.length, "every listing still public");
  assert.ok(
    [...store.rows.values()].every((r) => r.active),
    "nothing deactivated",
  );
}

test("an API outage part-way through fails the run and keeps the last snapshot", async () => {
  const { store, items } = await seeded();
  const writes = { ...store.writes };
  const run = await sync(store, items, { perPage: 10, failAt: 3 });
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "unavailable");
  assert.deepEqual(store.writes, writes, "a failed read writes nothing");
  assertSnapshotKept(store, items);
  assert.equal(
    store.lastSuccess("sunoblack").status,
    "success",
    "the last success is still the earlier run",
  );
});

test("an unexpected error from a provider is a failed run, not a crash", async () => {
  const { store, items } = await seeded();
  const run = await sync(store, items, {
    failAt: 1,
    failWith: new TypeError("Cannot read properties of undefined"),
  });
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "unexpected");
  assertSnapshotKept(store, items);
});

test("an empty response never empties the inventory", async () => {
  const { store, items } = await seeded();
  const run = await sync(store, []);
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "reduction");
  assertSnapshotKept(store, items);
});

test("an empty response from a provider that reports a total is incomplete", async () => {
  const { store, items } = await seeded();
  const run = await sync(store, [], { total: 40 });
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "incomplete");
  assertSnapshotKept(store, items);
});

test("an unexpected drop is refused until it is confirmed", async () => {
  const { store, items } = await seeded(40);
  const half = items.slice(0, 20);
  let run = await sync(store, half);
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "reduction");
  assert.match(run.errorMessage, /allowDropTo=20/);
  assertSnapshotKept(store, items);

  run = await sync(store, half, {}, { allowDropTo: 20 });
  assert.equal(run.status, "success");
  assert.equal(run.deactivated, 20);
  assert.equal(store.publicRows("sunoblack").length, 20);
});

test("a confirmed drop to zero is the only way to empty it", async () => {
  const { store } = await seeded(25);
  const run = await sync(store, [], {}, { allowDropTo: 0 });
  assert.equal(run.status, "success");
  assert.equal(run.deactivated, 25);
  assert.equal(store.publicRows("sunoblack").length, 0);
  assert.equal(store.rows.size, 25, "rows are kept, inactive");
});

test("ordinary churn under the threshold reconciles without confirmation", async () => {
  const { store, items } = await seeded(40);
  const run = await sync(store, [...items.slice(3), ...listings(2, 500)]);
  assert.equal(run.status, "success");
  assert.equal(run.deactivated, 3);
  assert.equal(run.inserted, 2);
});

test("incomplete pagination (fewer listings than the provider's total) changes nothing", async () => {
  const { store, items } = await seeded(40);
  const run = await sync(store, items.slice(0, 30), { total: 40 });
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "incomplete");
  assertSnapshotKept(store, items);
});

test("duplicates: one row per listing; of two different readings the newer wins", async () => {
  const store = new MemoryStore();
  const items = listings(5);
  const older = { ...items[2], title: "Older title", updatedAt: "2026-12-01T00:00:00.000Z" };
  const newer = { ...items[2], title: "Newer title", updatedAt: "2026-12-03T00:00:00.000Z" };
  const run = await sync(store, [...items, items[0], items[1], newer, older], { total: 9 });
  assert.equal(run.status, "success");
  assert.equal(run.inserted, 5);
  assert.equal(run.duplicates, 4);
  assert.equal(run.conflictingDuplicates, 2);
  assert.equal(store.rows.size, 5);
  assert.equal(row(store, items[2].providerId).title, "Newer title");
});

test("a few unreadable records warn; their ids still count as present", async () => {
  const { store, items } = await seeded(40);
  const bad = { ...items[5], images: ["not-a-url"] };
  const run = await sync(store, [...items.slice(0, 5), bad, ...items.slice(6, 39)], {
    rejected: [{ providerId: items[39].providerId, reason: "record has no title" }],
  });
  assert.equal(run.status, "success_with_warnings");
  assert.equal(run.invalid, 1);
  assert.equal(run.rejected, 1);
  assert.equal(run.deactivated, 0, "an unreadable record is not a removed listing");
  assertSnapshotKept(store, items);
});

test("a record without an id stops reconciliation for that run", async () => {
  const { store, items } = await seeded(40);
  const run = await sync(store, items.slice(0, 38), {
    rejected: [{ providerId: null, reason: "record has no id" }],
    total: 39,
  });
  assert.equal(run.status, "success_with_warnings");
  assert.equal(run.deactivated, 0);
  assert.match(run.warnings.join(" "), /not reconciled/);
  assertSnapshotKept(store, items);
});

test("a malformed response (too many unreadable records) fails the run", async () => {
  const { store, items } = await seeded(40);
  const broken = items.map((l, i) => (i % 5 === 0 ? { ...l, currency: "dollars" } : l));
  const run = await sync(store, broken);
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "malformed");
  assertSnapshotKept(store, items);
});

test("a provider restart (inventory moved under the cursor) is retried; endless restarts give up", async () => {
  const { store, items } = await seeded(40);
  const changed = items.map((l, i) =>
    i === 0 ? { ...l, priceAmountCents: 6000, customerPriceCents: 6900 } : l,
  );
  let run = await sync(store, changed, { perPage: 10, restarts: 2 });
  assert.equal(run.status, "success");
  assert.equal(run.restarts, 2);
  assert.equal(run.updated, 1);

  run = await sync(store, changed, { perPage: 10, restarts: 10 }, { maxRestarts: 3 });
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "incomplete");
  assertSnapshotKept(store, items);
});

test("an interrupted write (database lost mid-run) never deactivates, and the next run converges", async () => {
  const { store, items } = await seeded(40);
  const changed = items.map((l) => ({ ...l, maxGuests: 12 }));
  store.fail.upsert = 2; // two batches land, the third throws
  let run = await sync(store, changed, {}, { batchSize: 10 });
  assert.equal(run.status, "failed");
  assert.equal(run.errorCode, "unexpected");
  assert.equal([...store.rows.values()].filter((r) => r.maxGuests === 12).length, 20);
  assertSnapshotKept(store, items);

  delete store.fail.upsert;
  run = await sync(store, changed, {}, { batchSize: 10 });
  assert.equal(run.status, "success");
  assert.equal(run.updated, 20);
  assert.ok([...store.rows.values()].every((r) => r.maxGuests === 12));
});

test("a failure while marking removals leaves the rest in place for the next run", async () => {
  const { store, items } = await seeded(40);
  store.fail.deactivate = 0;
  let run = await sync(store, items.slice(2));
  assert.equal(run.status, "failed");
  assert.equal(store.publicRows("sunoblack").length, 40);
  delete store.fail.deactivate;
  run = await sync(store, items.slice(2));
  assert.equal(run.status, "success");
  assert.equal(run.deactivated, 2);
});

test("a dry run reads, checks and reports, and writes nothing", async () => {
  const { store, items } = await seeded(40);
  const writes = { ...store.writes };
  const run = await sync(store, [...items.slice(1), listing(700)], {}, { dryRun: true });
  assert.equal(run.status, "dry_run");
  assert.equal(run.inserted, 1);
  assert.equal(run.deactivated, 1);
  assert.deepEqual(store.writes, writes);
  assertSnapshotKept(store, items);
});

// ───────────────────────────── one job at a time ─────────────────────────────

test("simultaneous jobs: one runs, the other is skipped and writes nothing", async () => {
  const store = new MemoryStore();
  const items = listings(30);
  const [a, b] = await Promise.all([sync(store, items), sync(store, items)]);
  assert.deepEqual([a.status, b.status].sort(), ["skipped", "success"]);
  assert.equal(store.rows.size, 30);
  assert.equal(store.lock, null, "the lock is released");
});

test("a held lock skips the run; a dead run's lease expires on its own", async () => {
  const store = new MemoryStore();
  store.lock = { owner: "another-run", expiresAt: Date.now() + 60_000 };
  let run = await sync(store, listings(3));
  assert.equal(run.status, "skipped");
  assert.equal(store.rows.size, 0);
  store.lock = { owner: "crashed-run", expiresAt: Date.now() - 1 };
  run = await sync(store, listings(3));
  assert.equal(run.status, "success");
});

test("the lock is released after a failed run too", async () => {
  const store = new MemoryStore();
  await sync(store, listings(3), { failAt: 1 });
  assert.equal(store.lock, null);
});

// ───────────────────────────── incremental reads ─────────────────────────────

test("incremental: unchanged listings are confirmed, not re-sent; the high-water mark moves", async () => {
  const store = new MemoryStore();
  const items = listings(30);
  let run = await runInventorySync({
    provider: fakeProvider(items, { incremental: true }),
    store,
    ...quiet,
    mode: "incremental",
  });
  assert.equal(run.mode, "full", "no earlier run: read everything");
  assert.equal(run.highWaterMark, "2026-12-01T00:00:00.000Z");

  const changed = { ...items[4], amenities: ["wifi"], updatedAt: "2026-12-05T00:00:00.000Z" };
  const provider = fakeProvider([changed], {
    incremental: true,
    total: 30,
    unchanged: items.filter((_, i) => i !== 4).map((l) => l.providerId),
  });
  run = await runInventorySync({ provider, store, ...quiet, mode: "incremental" });
  assert.equal(run.status, "success");
  assert.equal(run.mode, "incremental");
  assert.equal(
    provider.calls[0].since,
    "2026-11-30T23:50:00.000Z",
    "reads since the last high-water mark, ten minutes early",
  );
  assert.equal(run.updated, 1);
  assert.equal(run.deactivated, 0);
  assert.equal(run.highWaterMark, "2026-12-05T00:00:00.000Z");
});

test("incremental: an id reported unchanged that isn't held makes the engine re-read everything", async () => {
  const store = new MemoryStore();
  const items = listings(30);
  await runInventorySync({
    provider: fakeProvider(items.slice(0, 29), { incremental: true }),
    store,
    ...quiet,
  });
  const provider = {
    name: "sunoblack",
    incremental: true,
    calls: [],
    async *pages(read) {
      this.calls.push(read);
      if (read.since)
        yield { listings: [], unchanged: items.map((l) => l.providerId), rejected: [], total: 30 };
      else yield { listings: items, unchanged: [], rejected: [], total: 30 };
    },
  };
  const run = await runInventorySync({ provider, store, ...quiet, mode: "incremental" });
  assert.equal(run.status, "success_with_warnings");
  assert.equal(provider.calls.length, 2);
  assert.equal(provider.calls[1].since, null);
  assert.equal(run.inserted, 1);
});

test("the store failing to start a run is a failed run", async () => {
  const store = new MemoryStore();
  store.fail.readState = 0;
  const run = await sync(store, listings(3));
  assert.equal(run.status, "failed");
  assert.equal(store.rows.size, 0);
});

test("errors carry a code the status endpoint and alerts can act on", () => {
  const e = new SyncError("reduction", "x", { a: 1 });
  assert.equal(e.code, "reduction");
  assert.equal(e.detail.a, 1);
});
