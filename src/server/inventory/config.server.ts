/**
 * Environment-based wiring for the inventory sync: which provider, where its data comes from, and the store.
 *
 *   INVENTORY_PROVIDER        sharetribe (default, current production) | sunoblack
 *   SUNOBLACK_FEED_URL        the PRNM Inventory API's first page, e.g.
 *                             https://www.poolrentalnearme.com/feeds/v1/inventory.json (required for sunoblack)
 *   INVENTORY_SYNC_ENABLED    1 to let the hook write; anything else runs dry (reads, checks, writes nothing)
 *   INVENTORY_EXCLUDED_IDS    comma-separated listing ids kept off public pages (added to NON_PUBLIC_LISTING_IDS)
 *   INVENTORY_MAX_DROP_RATIO  drop guard, default 0.2
 *   INVENTORY_SITE_URL        origin of the old Sharetribe listing URLs, default https://www.poolrentalnearme.com
 *
 * Sharetribe credentials stay where they are (SHARETRIBE_INTEG_CLIENT_ID / _SECRET, read by sharetribe.server.ts).
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { integrationGet } from "@/server/sharetribe.server";
import { CUSTOMER_BOOKING_FEE_PCT } from "@/lib/pricing";
import { NON_PUBLIC_LISTING_IDS } from "@/lib/sitemap-rules";
import { createSharetribeProvider } from "./providers/sharetribe";
import { createSunoblackProvider } from "./providers/sunoblack";
import { createSupabaseStore } from "./supabase-store";
import { SyncError, type InventoryProvider, type ProviderName } from "./model";
import type { InventoryStore, SyncOptions } from "./engine";

export function configuredProviderName(env: Record<string, string | undefined> = process.env): ProviderName {
  const name = (env.INVENTORY_PROVIDER ?? "sharetribe").trim().toLowerCase();
  if (name !== "sharetribe" && name !== "sunoblack") throw new SyncError("config", `INVENTORY_PROVIDER must be sharetribe or sunoblack, not "${name}"`);
  return name;
}

export function createConfiguredProvider(env: Record<string, string | undefined> = process.env): InventoryProvider {
  const name = configuredProviderName(env);
  if (name === "sunoblack") {
    const feedUrl = env.SUNOBLACK_FEED_URL?.trim();
    if (!feedUrl) throw new SyncError("config", "SUNOBLACK_FEED_URL is not set");
    return createSunoblackProvider({ feedUrl });
  }
  return createSharetribeProvider({
    get: (path, query) => integrationGet(path, query),
    siteUrl: env.INVENTORY_SITE_URL?.trim() || "https://www.poolrentalnearme.com",
    feePct: CUSTOMER_BOOKING_FEE_PCT,
  });
}

export function createConfiguredStore(): InventoryStore {
  return createSupabaseStore(supabaseAdmin as any);
}

export function syncDefaults(env: Record<string, string | undefined> = process.env): Pick<SyncOptions, "excludedIds" | "feePct" | "maxDropRatio" | "dryRun"> {
  const extra = (env.INVENTORY_EXCLUDED_IDS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const ratio = Number(env.INVENTORY_MAX_DROP_RATIO);
  return {
    excludedIds: new Set([...NON_PUBLIC_LISTING_IDS.map((id) => id.toLowerCase()), ...extra]),
    feePct: CUSTOMER_BOOKING_FEE_PCT,
    maxDropRatio: Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? ratio : 0.2,
    dryRun: env.INVENTORY_SYNC_ENABLED !== "1",
  };
}
