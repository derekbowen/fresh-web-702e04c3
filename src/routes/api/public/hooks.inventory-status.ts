import { createFileRoute } from "@tanstack/react-router";
import { authorizeHookRequest } from "@/server/hook-auth.server";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { inventoryReadSource } from "@/lib/inventory-read-source";
import { configuredProviderName } from "@/server/inventory/config.server";

/**
 * Monitoring for the inventory sync: the configured provider and read source, the public provider the view
 * shows, the last successful sync per provider and how old it is, the last ten runs, and active listings for the configured provider, and the public count the view serves.
 * `healthy` is false when the last success is older than INVENTORY_STALE_HOURS (default 3) or the latest run
 * failed. Same auth as every hook.
 */
async function handle(request: Request) {
  const unauth = await authorizeHookRequest(request);
  if (unauth) return unauth;
  const sb = supabaseAdmin as any;
  let provider: string;
  try {
    provider = configuredProviderName();
  } catch (err) {
    provider = `invalid: ${err instanceof Error ? err.message : String(err)}`;
  }
  const staleHours =
    Number(process.env.INVENTORY_STALE_HOURS) > 0 ? Number(process.env.INVENTORY_STALE_HOURS) : 3;
  const [settings, last, runs, active, publicCount] = await Promise.all([
    sb.from("inventory_settings").select("key, value"),
    sb.from("inventory_sync_last_success").select("*"),
    sb
      .from("inventory_sync_runs")
      .select(
        "id, provider, mode, status, started_at, finished_at, present_after, inserted_count, updated_count, deactivated_count, price_mismatch_count, error_code, error_message",
      )
      .order("started_at", { ascending: false })
      .limit(10),
    sb
      .from("inventory_listings")
      .select("provider", { count: "exact", head: true })
      .eq("provider", provider)
      .eq("is_active", true),
    sb
      .from("inventory_listings_compat")
      .select("id", { count: "exact", head: true })
      .eq("state", "published")
      .eq("is_deleted", false),
  ]);
  const error = [settings, last, runs, active, publicCount].find((r) => r.error)?.error;
  if (error)
    return new Response(JSON.stringify({ healthy: false, error: error.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  const lastForProvider = (last.data ?? []).find((r: any) => r.provider === provider) ?? null;
  const ageHours = lastForProvider?.finished_at
    ? (Date.now() - Date.parse(lastForProvider.finished_at)) / 3_600_000
    : null;
  const latest = (runs.data ?? []).find(
    (r: any) => r.provider === provider && r.status !== "skipped" && r.status !== "dry_run",
  );
  const healthy = ageHours !== null && ageHours <= staleHours && latest?.status !== "failed";
  const body = {
    healthy,
    provider,
    readSource: inventoryReadSource(),
    publicProvider:
      (settings.data ?? []).find((r: any) => r.key === "public_provider")?.value ?? null,
    lastSuccess: lastForProvider,
    lastSuccessAgeHours: ageHours === null ? null : Math.round(ageHours * 10) / 10,
    activeListings: active.count ?? null,
    publicListings: publicCount.count ?? null,
    recentRuns: runs.data ?? [],
  };
  return new Response(JSON.stringify(body), {
    status: healthy ? 200 : 503,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const Route = createFileRoute("/api/public/hooks/inventory-status")({
  server: { handlers: { GET: async ({ request }) => handle(request) } },
});
