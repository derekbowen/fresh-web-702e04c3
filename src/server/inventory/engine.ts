/**
 * The inventory sync engine. One run: take the lock, read every page from the configured provider, prove the
 * read complete and sane, then write what changed and, only then, mark listings that are gone.
 *
 * What protects inventory:
 *  - Nothing is written until the whole walk has been read and checked. A failed request (after retries), a
 *    malformed page, a cursor loop, pagination that stops short of the provider's own total, or a provider
 *    restart that keeps recurring fails the run with the last good snapshot untouched.
 *  - Listings are only ever deactivated by a complete, validated read that no longer contains them, and never
 *    deleted. A record the engine could not map or validate still counts as present.
 *  - An unexpected drop (default: more than 20% of a snapshot of 20 or more, or to zero) fails the run unless
 *    the operator confirms the new size for that run (allowDropTo).
 *  - One run at a time: a lock with a lease that is renewed as the walk goes and expires if a run dies.
 *
 * Pure module: the provider, the store and the clock are injected.
 */
import { loadGazetteer, resolveLocation } from "./geo.ts";
import {
  contentHash,
  exclusionReason,
  expectedCustomerCents,
  validateListing,
} from "./validate.ts";
import {
  SyncError,
  isSyncError,
  type InventoryListing,
  type InventoryProvider,
  type ProviderName,
} from "./model.ts";

export type StoredState = { hash: string | null; active: boolean };

export type StoredRow = InventoryListing & {
  hash: string;
  exclusion: string | null;
};

export type RunStatus =
  | "running"
  | "success"
  | "success_with_warnings"
  | "failed"
  | "skipped"
  | "dry_run";

export type RunRecord = {
  runId: string;
  provider: ProviderName;
  mode: "full" | "incremental";
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  since: string | null;
  pages: number;
  restarts: number;
  received: number;
  unchangedReported: number;
  duplicates: number;
  conflictingDuplicates: number;
  invalid: number;
  rejected: number;
  excluded: number;
  inserted: number;
  updated: number;
  reactivated: number;
  deactivated: number;
  activeBefore: number;
  presentAfter: number;
  providerTotal: number | null;
  priceMismatches: number;
  warnings: string[];
  samples: Record<string, string[]>;
  highWaterMark: string | null;
  errorCode: string | null;
  errorMessage: string | null;
};

export interface InventoryStore {
  /** Take the single sync lock for `owner`, for ttlSeconds; false when another live run holds it. */
  acquireLock(owner: string, ttlSeconds: number): Promise<boolean>;
  /** Extend the lease; false when the lock is no longer ours. */
  renewLock(owner: string, ttlSeconds: number): Promise<boolean>;
  releaseLock(owner: string): Promise<void>;
  startRun(run: RunRecord): Promise<void>;
  finishRun(run: RunRecord): Promise<void>;
  /** Every stored listing of a provider, active or not, by provider id. */
  readState(provider: ProviderName): Promise<Map<string, StoredState>>;
  /** Insert or update; each row becomes active. */
  upsert(rows: StoredRow[], runId: string, at: string): Promise<void>;
  /** Mark listings inactive (never deleted). */
  deactivate(provider: ProviderName, ids: string[], runId: string, at: string): Promise<void>;
  /** The newest provider updatedAt of the last successful run, for incremental reads. */
  lastHighWaterMark(provider: ProviderName): Promise<string | null>;
}

export type SyncOptions = {
  provider: InventoryProvider;
  store: InventoryStore;
  mode?: "full" | "incremental";
  dryRun?: boolean;
  excludedIds?: ReadonlySet<string>;
  /** The booking engine's guest fee, percent (the marketplace's CUSTOMER_BOOKING_FEE_PCT). */
  feePct: number;
  /** Fail when present < (1 - maxDropRatio) x the active snapshot. */
  maxDropRatio?: number;
  /** The drop guard applies to snapshots at least this large (a drop to zero always counts). */
  minSnapshotForGuard?: number;
  /** Operator confirmation for one run: the new size the drop guard should accept (null: none). */
  allowDropTo?: number | null;
  /** Fail when more than this share of received records can't be mapped or validated. */
  maxInvalidRatio?: number;
  maxRestarts?: number;
  lockTtlSeconds?: number;
  batchSize?: number;
  /** Resolve city and state with the gazetteer (default true). */
  resolveGeo?: boolean;
  runId?: string;
  now?: () => Date;
  log?: (event: string, detail?: Record<string, unknown>) => void;
};

const SAMPLE = 10;

export async function runInventorySync(options: SyncOptions): Promise<RunRecord> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const { provider, store } = options;
  const runId = options.runId ?? cryptoRandomId();
  const ttl = options.lockTtlSeconds ?? 900;
  const run: RunRecord = {
    runId,
    provider: provider.name,
    mode: options.mode === "incremental" && provider.incremental ? "incremental" : "full",
    status: "running",
    startedAt: now().toISOString(),
    finishedAt: null,
    since: null,
    pages: 0,
    restarts: 0,
    received: 0,
    unchangedReported: 0,
    duplicates: 0,
    conflictingDuplicates: 0,
    invalid: 0,
    rejected: 0,
    excluded: 0,
    inserted: 0,
    updated: 0,
    reactivated: 0,
    deactivated: 0,
    activeBefore: 0,
    presentAfter: 0,
    providerTotal: null,
    priceMismatches: 0,
    warnings: [],
    samples: {},
    highWaterMark: null,
    errorCode: null,
    errorMessage: null,
  };
  const sample = (key: string, id: string) => {
    const list = (run.samples[key] ??= []);
    if (list.length < SAMPLE) list.push(id);
  };

  if (!(await store.acquireLock(runId, ttl))) {
    run.status = "skipped";
    run.finishedAt = now().toISOString();
    run.warnings.push("Another inventory sync holds the lock; this run did nothing.");
    log("skipped", { runId });
    await store.finishRun(run).catch(() => {});
    return run;
  }

  let lastRenew = Date.now();
  const keepLock = async () => {
    if (Date.now() - lastRenew < (ttl * 1000) / 3) return;
    lastRenew = Date.now();
    if (!(await store.renewLock(runId, ttl)))
      throw new SyncError(
        "store",
        "The sync lock was lost mid-run (another run took it after the lease ran out)",
      );
  };

  try {
    await store.startRun(run);
    const state = await store.readState(provider.name);
    let activeBefore = 0;
    for (const s of state.values()) if (s.active) activeBefore += 1;
    run.activeBefore = activeBefore;
    if (run.mode === "incremental") {
      const hwm = await store.lastHighWaterMark(provider.name);
      if (hwm === null) {
        run.mode = "full";
        run.warnings.push("No earlier successful run to read changes since: read everything.");
      } else {
        // Ten minutes' overlap: a listing changed while the last run was reading comes again, never missed.
        run.since = new Date(Date.parse(hwm) - 10 * 60_000).toISOString();
      }
    }

    // ---- read everything ---------------------------------------------------------------------------------
    let walk = await readAll(provider, run, options, keepLock, log);
    if (run.mode === "incremental") {
      const lost = [...walk.unchanged].filter((id) => state.get(id)?.active !== true);
      if (lost.length > 0) {
        // The provider says these are unchanged, but we don't hold them as active: our snapshot is behind, so
        // read everything once rather than trust it.
        run.warnings.push(
          `${lost.length} listing(s) reported unchanged are not in the active snapshot: re-read in full.`,
        );
        lost.slice(0, SAMPLE).forEach((id) => sample("unchangedNotHeld", id));
        run.mode = "full";
        run.since = null;
        walk = await readAll(provider, run, options, keepLock, log);
      }
    }

    // ---- prove it ----------------------------------------------------------------------------------------
    const bad = walk.invalid.size + walk.rejectedIds.size + walk.rejectedWithoutId;
    const received = walk.listings.size + bad;
    run.received = received;
    run.invalid = walk.invalid.size;
    run.rejected = walk.rejectedIds.size + walk.rejectedWithoutId;
    const maxInvalid = options.maxInvalidRatio ?? 0.05;
    if (bad > 2 && bad / Math.max(1, received) > maxInvalid) {
      throw new SyncError(
        "malformed",
        `${bad} of ${received} records could not be read (more than ${Math.round(maxInvalid * 100)}%)`,
        { bad, received },
      );
    }
    const present = new Set<string>([
      ...walk.listings.keys(),
      ...walk.unchanged,
      ...walk.invalid.keys(),
      ...walk.rejectedIds,
    ]);
    run.presentAfter = present.size;
    run.providerTotal = walk.total ?? null;
    if (walk.total !== undefined) {
      const slack = Math.max(5, Math.ceil(walk.total * 0.02));
      if (present.size < walk.total - slack) {
        throw new SyncError(
          "incomplete",
          `Read ${present.size} listings but the provider reported ${walk.total} at the start`,
          { present: present.size, total: walk.total },
        );
      }
    }
    const minGuard = options.minSnapshotForGuard ?? 20;
    const maxDrop = options.maxDropRatio ?? 0.2;
    const confirmed =
      options.allowDropTo !== undefined &&
      options.allowDropTo !== null &&
      present.size >= options.allowDropTo;
    if (
      !confirmed &&
      activeBefore > 0 &&
      (present.size === 0 ||
        (activeBefore >= minGuard && present.size < activeBefore * (1 - maxDrop)))
    ) {
      throw new SyncError(
        "reduction",
        `Inventory would drop from ${activeBefore} to ${present.size}; confirm with allowDropTo=${present.size} if this is real`,
        { activeBefore, present: present.size },
      );
    }

    // ---- shape what was read -------------------------------------------------------------------------------
    const g = options.resolveGeo === false ? null : await loadGazetteer();
    const rows: StoredRow[] = [];
    let highWater: string | null = null;
    for (const l of walk.listings.values()) {
      const located = g
        ? resolveLocation(g, {
            city: l.city,
            stateCode: l.stateCode,
            country: l.country,
            lat: l.latitude,
            lng: l.longitude,
            source: l.locationSource,
          })
        : { city: l.city, stateCode: l.stateCode, country: l.country, source: l.locationSource };
      const listing: InventoryListing = {
        ...l,
        city: located.city,
        stateCode: located.stateCode,
        country: located.country,
        locationSource: located.source,
      };
      if (
        listing.priceAmountCents !== null &&
        listing.priceAmountCents > 0 &&
        listing.customerPriceCents !== null &&
        listing.customerPriceCents !==
          expectedCustomerCents(listing.priceAmountCents, options.feePct)
      ) {
        run.priceMismatches += 1;
        sample("priceMismatch", listing.providerId);
      }
      const exclusion = exclusionReason(listing, options.excludedIds);
      if (exclusion !== null) {
        run.excluded += 1;
        sample(exclusion, listing.providerId);
      }
      if (
        listing.updatedAt !== null &&
        (highWater === null || Date.parse(listing.updatedAt) > Date.parse(highWater))
      )
        highWater = listing.updatedAt;
      const hash = contentHash(listing) + (exclusion ? `:${exclusion}` : "");
      const before = state.get(listing.providerId);
      if (before === undefined) {
        run.inserted += 1;
        rows.push({ ...listing, hash, exclusion });
      } else if (!before.active) {
        run.reactivated += 1;
        sample("reactivated", listing.providerId);
        rows.push({ ...listing, hash, exclusion });
      } else if (before.hash !== hash) {
        run.updated += 1;
        rows.push({ ...listing, hash, exclusion });
      }
    }
    // Gone: active here, absent from a read now proven complete.
    const gone = [...state.entries()]
      .filter(([id, s]) => s.active && !present.has(id))
      .map(([id]) => id);
    gone.slice(0, SAMPLE).forEach((id) => sample("deactivated", id));
    run.highWaterMark =
      highWater ?? (await store.lastHighWaterMark(provider.name).catch(() => null));
    if (run.priceMismatches > 0)
      run.warnings.push(
        `${run.priceMismatches} listing(s) carry a guest price that isn't the host price plus ${options.feePct}%: check the booking engine's fee.`,
      );
    if (walk.rejectedWithoutId > 0)
      run.warnings.push(`${walk.rejectedWithoutId} record(s) had no id.`);

    if (options.dryRun) {
      run.deactivated = gone.length;
      run.status = "dry_run";
      run.finishedAt = now().toISOString();
      await store.finishRun(run);
      log("dry_run", { runId, rows: rows.length, gone: gone.length });
      return run;
    }

    // ---- write ---------------------------------------------------------------------------------------------
    const at = now().toISOString();
    const batch = options.batchSize ?? 500;
    for (let i = 0; i < rows.length; i += batch) {
      await keepLock();
      await store.upsert(rows.slice(i, i + batch), runId, at);
    }
    if (walk.rejectedWithoutId > 0) {
      run.warnings.push(
        "Missing listings were not reconciled this run: a record without an id could be any of them.",
      );
    } else {
      for (let i = 0; i < gone.length; i += batch) {
        await keepLock();
        await store.deactivate(provider.name, gone.slice(i, i + batch), runId, at);
      }
      run.deactivated = gone.length;
    }
    run.status =
      run.warnings.length > 0 || run.invalid > 0 || run.rejected > 0
        ? "success_with_warnings"
        : "success";
    run.finishedAt = now().toISOString();
    await store.finishRun(run);
    log("success", {
      runId,
      inserted: run.inserted,
      updated: run.updated,
      deactivated: run.deactivated,
    });
    return run;
  } catch (err) {
    run.status = "failed";
    run.finishedAt = now().toISOString();
    run.errorCode = isSyncError(err) ? err.code : "unexpected";
    run.errorMessage = err instanceof Error ? err.message : String(err);
    log("failed", { runId, code: run.errorCode, message: run.errorMessage });
    await store.finishRun(run).catch(() => {});
    return run;
  } finally {
    await store.releaseLock(runId).catch(() => {});
  }
}

type Walk = {
  listings: Map<string, InventoryListing>;
  unchanged: Set<string>;
  invalid: Map<string, string[]>;
  rejectedIds: Set<string>;
  rejectedWithoutId: number;
  total: number | undefined;
};

async function readAll(
  provider: InventoryProvider,
  run: RunRecord,
  options: SyncOptions,
  keepLock: () => Promise<void>,
  log: NonNullable<SyncOptions["log"]>,
): Promise<Walk> {
  const maxRestarts = options.maxRestarts ?? 3;
  for (let attempt = 0; ; attempt += 1) {
    const walk: Walk = {
      listings: new Map(),
      unchanged: new Set(),
      invalid: new Map(),
      rejectedIds: new Set(),
      rejectedWithoutId: 0,
      total: undefined,
    };
    let duplicates = 0;
    let conflicting = 0;
    let pages = 0;
    try {
      for await (const page of provider.pages({ since: run.since })) {
        pages += 1;
        await keepLock();
        if (page.total !== undefined && walk.total === undefined) walk.total = page.total;
        for (const l of page.listings) {
          const problems = validateListing(l);
          if (problems.length > 0) {
            walk.invalid.set(l.providerId, problems);
            continue;
          }
          const seen = walk.listings.get(l.providerId);
          if (seen !== undefined) {
            duplicates += 1;
            if (contentHash(seen) !== contentHash(l)) {
              conflicting += 1;
              // Keep the newer reading of the two.
              if (
                l.updatedAt !== null &&
                (seen.updatedAt === null || Date.parse(l.updatedAt) > Date.parse(seen.updatedAt))
              )
                walk.listings.set(l.providerId, l);
            }
            continue;
          }
          walk.listings.set(l.providerId, l);
        }
        for (const id of page.unchanged) walk.unchanged.add(id);
        run.unchangedReported = walk.unchanged.size;
        for (const r of page.rejected) {
          if (r.providerId === null) walk.rejectedWithoutId += 1;
          else walk.rejectedIds.add(r.providerId);
        }
      }
      // A listing sent in full and listed as unchanged is just present.
      for (const id of walk.listings.keys()) walk.unchanged.delete(id);
      run.pages = pages;
      run.duplicates = duplicates;
      run.conflictingDuplicates = conflicting;
      return walk;
    } catch (err) {
      if (isSyncError(err) && err.code === "restart" && attempt < maxRestarts) {
        run.restarts += 1;
        log("restart", { attempt: attempt + 1, pages });
        continue;
      }
      if (isSyncError(err) && err.code === "restart")
        throw new SyncError(
          "incomplete",
          `The provider asked for a restart ${attempt + 1} times; giving up for this run`,
        );
      throw err;
    }
  }
}

function cryptoRandomId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}
