import { createFileRoute } from "@tanstack/react-router";
import { authorizeHookRequest } from "@/server/hook-auth.server";
import { runInventorySync } from "@/server/inventory/engine";
import {
  createConfiguredProvider,
  createConfiguredStore,
  syncDefaults,
} from "@/server/inventory/config.server";
import { isSyncError } from "@/server/inventory/model";

/**
 * Runs one inventory sync (src/server/inventory/engine.ts) with the provider INVENTORY_PROVIDER names. Writes only
 * to the inventory_* tables, and only when INVENTORY_SYNC_ENABLED=1; otherwise a dry run. The existing
 * /api/public/hooks/sync-listings (Sharetribe -> synced_listings) is untouched and keeps running alongside.
 *
 * Query: mode=full|incremental (default full) · dryRun=1 · allowDropTo=<n> (confirm a large drop for this run).
 * 200 when the run succeeded or was a dry run, 409 when another run holds the lock, 500 when it failed (the
 * previous snapshot is kept), with the run record as JSON.
 */
async function handle(request: Request) {
  const unauth = await authorizeHookRequest(request);
  if (unauth) return unauth;
  const url = new URL(request.url);
  try {
    const defaults = syncDefaults();
    const allowDropTo = url.searchParams.get("allowDropTo");
    const run = await runInventorySync({
      ...defaults,
      provider: createConfiguredProvider(),
      store: createConfiguredStore(),
      mode: url.searchParams.get("mode") === "incremental" ? "incremental" : "full",
      dryRun: defaults.dryRun || url.searchParams.get("dryRun") === "1",
      allowDropTo: allowDropTo !== null && /^\d+$/.test(allowDropTo) ? Number(allowDropTo) : null,
      log: (event, detail) =>
        console.log(`[inventory-sync] ${event}`, JSON.stringify(detail ?? {})),
    });
    const status = run.status === "failed" ? 500 : run.status === "skipped" ? 409 : 200;
    return new Response(JSON.stringify(run), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const body = {
      status: "failed",
      errorCode: isSyncError(err) ? err.code : "unexpected",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
    return new Response(JSON.stringify(body), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export const Route = createFileRoute("/api/public/hooks/inventory-sync")({
  server: {
    handlers: {
      POST: async ({ request }) => handle(request),
      GET: async ({ request }) => handle(request),
    },
  },
});
