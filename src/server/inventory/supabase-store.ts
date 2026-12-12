/**
 * The InventoryStore on Supabase (tables from supabase/migrations/20261212100000_inventory_sync_engine.sql).
 * Takes the client as a parameter, so the same code runs in the app (supabaseAdmin) and in the command-line
 * runner (scripts/inventory-sync.mjs, a service-role client from env). Every write it makes goes to the
 * inventory_* tables only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { cityKey } from "./geo.ts";
import { SyncError, type ProviderName } from "./model.ts";
import type { InventoryStore, RunRecord, StoredRow, StoredState } from "./engine.ts";

const PAGE = 1000;
const ID_BATCH = 100;

function fail(what: string, error: { message?: string } | null | undefined): never {
  throw new SyncError("store", `${what}: ${error?.message ?? "unknown error"}`);
}

export function createSupabaseStore(client: SupabaseClient): InventoryStore {
  const sb = client as any;
  return {
    async acquireLock(owner, ttlSeconds) {
      const { data, error } = await sb.rpc("inventory_sync_try_lock", {
        p_owner: owner,
        p_ttl_seconds: ttlSeconds,
      });
      if (error) fail("Taking the sync lock", error);
      return data === true;
    },
    async renewLock(owner, ttlSeconds) {
      const { data, error } = await sb.rpc("inventory_sync_renew_lock", {
        p_owner: owner,
        p_ttl_seconds: ttlSeconds,
      });
      if (error) fail("Renewing the sync lock", error);
      return data === true;
    },
    async releaseLock(owner) {
      const { error } = await sb.rpc("inventory_sync_release_lock", { p_owner: owner });
      if (error) fail("Releasing the sync lock", error);
    },
    async startRun(run) {
      const { error } = await sb.from("inventory_sync_runs").insert(runRow(run));
      if (error) fail("Recording the run", error);
    },
    async finishRun(run) {
      const { error } = await sb
        .from("inventory_sync_runs")
        .upsert(runRow(run), { onConflict: "id" });
      if (error) fail("Recording the run's result", error);
    },
    async readState(provider) {
      const out = new Map<string, StoredState>();
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await sb
          .from("inventory_listings")
          .select("provider_listing_id, content_hash, is_active")
          .eq("provider", provider)
          .order("provider_listing_id", { ascending: true })
          .range(from, from + PAGE - 1);
        if (error) fail("Reading the current snapshot", error);
        const rows: any[] = data ?? [];
        for (const r of rows)
          out.set(r.provider_listing_id, { hash: r.content_hash, active: r.is_active === true });
        if (rows.length < PAGE) return out;
      }
    },
    async upsert(rows, runId, at) {
      if (rows.length === 0) return;
      const { error } = await sb.from("inventory_listings").upsert(
        rows.map((r) => listingRow(r, runId, at)),
        { onConflict: "provider,provider_listing_id" },
      );
      if (error) fail(`Writing ${rows.length} listings`, error);
    },
    async deactivate(provider, ids, runId, at) {
      for (let i = 0; i < ids.length; i += ID_BATCH) {
        const { error } = await sb
          .from("inventory_listings")
          .update({ is_active: false, deactivated_at: at, last_run_id: runId, updated_at: at })
          .eq("provider", provider)
          .eq("is_active", true)
          .in("provider_listing_id", ids.slice(i, i + ID_BATCH));
        if (error) fail("Marking missing listings inactive", error);
      }
    },
    async lastHighWaterMark(provider: ProviderName) {
      const { data, error } = await sb
        .from("inventory_sync_runs")
        .select("high_water_mark")
        .eq("provider", provider)
        .in("status", ["success", "success_with_warnings"])
        .not("high_water_mark", "is", null)
        .order("finished_at", { ascending: false })
        .limit(1);
      if (error) fail("Reading the last high-water mark", error);
      return (data?.[0]?.high_water_mark as string | undefined) ?? null;
    },
  };
}

/** One listing as a row. first_seen_at is left to its default on insert and never overwritten. */
export function listingRow(r: StoredRow, runId: string, at: string) {
  return {
    provider: r.provider,
    provider_listing_id: r.providerId,
    slug: r.slug,
    url: r.url,
    title: r.title,
    description: r.description,
    category: r.category,
    listing_type: r.listingType,
    image_urls: r.images,
    primary_image_url: r.images[0] ?? null,
    price_amount_cents: r.priceAmountCents,
    customer_price_cents: r.customerPriceCents,
    currency: r.currency,
    unit: r.unit,
    max_guests: r.maxGuests,
    amenities: r.amenities,
    water_type: r.waterType,
    rating_average: r.ratingAverage,
    review_count: r.reviewCount,
    city: r.city,
    city_slug: cityKey(r.city),
    state_code: r.stateCode,
    country: r.country,
    location_source: r.locationSource,
    latitude: r.latitude,
    longitude: r.longitude,
    provider_created_at: r.createdAt,
    provider_updated_at: r.updatedAt,
    content_hash: r.hash,
    exclusion_reason: r.exclusion,
    is_active: true,
    deactivated_at: null,
    last_changed_at: at,
    last_run_id: runId,
    updated_at: at,
  };
}

function runRow(run: RunRecord) {
  return {
    id: run.runId,
    provider: run.provider,
    mode: run.mode,
    status: run.status,
    started_at: run.startedAt,
    finished_at: run.finishedAt,
    since: run.since,
    high_water_mark: run.highWaterMark,
    active_before: run.activeBefore,
    present_after: run.presentAfter,
    provider_total: run.providerTotal,
    inserted_count: run.inserted,
    updated_count: run.updated,
    reactivated_count: run.reactivated,
    deactivated_count: run.deactivated,
    excluded_count: run.excluded,
    invalid_count: run.invalid,
    rejected_count: run.rejected,
    price_mismatch_count: run.priceMismatches,
    error_code: run.errorCode,
    error_message: run.errorMessage,
    stats: {
      pages: run.pages,
      restarts: run.restarts,
      received: run.received,
      unchangedReported: run.unchangedReported,
      duplicates: run.duplicates,
      conflictingDuplicates: run.conflictingDuplicates,
      warnings: run.warnings,
      samples: run.samples,
    },
  };
}
