/**
 * The app's wiring for the inventory sync: the provider INVENTORY_PROVIDER names, the Supabase store, and the
 * defaults (settings.ts lists every variable). Sharetribe credentials stay where they are
 * (SHARETRIBE_INTEG_CLIENT_ID / _SECRET, read by sharetribe.server.ts).
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { integrationGet } from "@/server/sharetribe.server";
import { CUSTOMER_BOOKING_FEE_PCT } from "@/lib/pricing";
import { NON_PUBLIC_LISTING_IDS } from "@/lib/sitemap-rules";
import { createSharetribeProvider } from "./providers/sharetribe";
import { createSunoblackProvider } from "./providers/sunoblack";
import { createSupabaseStore } from "./supabase-store";
import {
  configuredProviderName as providerFrom,
  legacySiteUrl,
  sunoblackFeedUrl,
  syncDefaults as defaultsFrom,
} from "./settings";
import type { InventoryProvider, ProviderName } from "./model";
import type { InventoryStore, SyncOptions } from "./engine";

type Env = Record<string, string | undefined>;

export function configuredProviderName(env: Env = process.env): ProviderName {
  return providerFrom(env);
}

export function createConfiguredProvider(env: Env = process.env): InventoryProvider {
  if (providerFrom(env) === "sunoblack")
    return createSunoblackProvider({ feedUrl: sunoblackFeedUrl(env) });
  return createSharetribeProvider({
    get: (path, query) => integrationGet(path, query),
    siteUrl: legacySiteUrl(env),
    feePct: CUSTOMER_BOOKING_FEE_PCT,
  });
}

export function createConfiguredStore(): InventoryStore {
  return createSupabaseStore(supabaseAdmin as any);
}

export function syncDefaults(
  env: Env = process.env,
): Pick<SyncOptions, "excludedIds" | "feePct" | "maxDropRatio" | "dryRun"> {
  return defaultsFrom(env, {
    nonPublicIds: NON_PUBLIC_LISTING_IDS,
    feePct: CUSTOMER_BOOKING_FEE_PCT,
  });
}
