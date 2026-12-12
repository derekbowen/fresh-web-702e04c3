/**
 * The inventory sync's settings, read from the environment. Shared by the app's hook (config.server.ts) and the
 * command-line runner (scripts/inventory-sync.mjs), so both read the same variables the same way. Pure module.
 *
 *   INVENTORY_PROVIDER        sharetribe (default, current production) | sunoblack
 *   SUNOBLACK_FEED_URL        the PRNM Inventory API's first page, e.g.
 *                             https://www.poolrentalnearme.com/feeds/v1/inventory.json (required for sunoblack)
 *   INVENTORY_SYNC_ENABLED    1 to write; anything else runs dry (reads, checks, reports, writes nothing)
 *   INVENTORY_EXCLUDED_IDS    comma-separated listing ids kept off public pages (added to NON_PUBLIC_LISTING_IDS)
 *   INVENTORY_MAX_DROP_RATIO  drop guard, default 0.2 (a full read that would deactivate more than 20% fails)
 *   INVENTORY_SITE_URL        origin of the old Sharetribe listing URLs, default https://www.poolrentalnearme.com
 */
import { SyncError, type ProviderName } from "./model.ts";
import type { SyncOptions } from "./engine.ts";

type Env = Record<string, string | undefined>;

export function configuredProviderName(env: Env): ProviderName {
  const name = (env.INVENTORY_PROVIDER ?? "sharetribe").trim().toLowerCase() || "sharetribe";
  if (name !== "sharetribe" && name !== "sunoblack")
    throw new SyncError(
      "config",
      `INVENTORY_PROVIDER must be sharetribe or sunoblack, not "${name}"`,
    );
  return name;
}

export function sunoblackFeedUrl(env: Env): string {
  const feedUrl = env.SUNOBLACK_FEED_URL?.trim();
  if (!feedUrl) throw new SyncError("config", "SUNOBLACK_FEED_URL is not set");
  return feedUrl;
}

export function legacySiteUrl(env: Env): string {
  return env.INVENTORY_SITE_URL?.trim() || "https://www.poolrentalnearme.com";
}

export function syncDefaults(
  env: Env,
  fixed: { nonPublicIds: readonly string[]; feePct: number },
): Pick<SyncOptions, "excludedIds" | "feePct" | "maxDropRatio" | "dryRun"> {
  const extra = (env.INVENTORY_EXCLUDED_IDS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const ratio = Number(env.INVENTORY_MAX_DROP_RATIO);
  return {
    excludedIds: new Set([...fixed.nonPublicIds.map((id) => id.toLowerCase()), ...extra]),
    feePct: fixed.feePct,
    maxDropRatio: Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? ratio : 0.2,
    dryRun: env.INVENTORY_SYNC_ENABLED?.trim() !== "1",
  };
}
