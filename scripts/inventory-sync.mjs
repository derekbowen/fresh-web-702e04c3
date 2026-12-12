#!/usr/bin/env node
// Runs one inventory sync outside the web app: for a server cron or a CI schedule, for large inventories (a full
// read of 100,000 Sunoblack listings is ~6,700 feed requests, far longer than a web request may run), and for
// shadow runs and dry runs during the migration (docs/INVENTORY-SWITCH-RUNBOOK.md).
//
//   node scripts/inventory-sync.mjs [--mode=full|incremental] [--dry-run] [--allow-drop-to=N] [--quiet]   (Node 22.18+)
//   npm run inventory:build && node --env-file=.env ops/inventory/dist/run.mjs [same options]   (Node 20; EAST)
//
// Environment (the same variables as the app; src/server/inventory/settings.ts):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY      the database to write (its inventory_* tables only)
//   INVENTORY_PROVIDER                           sharetribe (default) | sunoblack
//   SUNOBLACK_FEED_URL                           for sunoblack
//   SHARETRIBE_INTEG_CLIENT_ID / _SECRET         for sharetribe
//   INVENTORY_SYNC_ENABLED=1                     to write; otherwise every run is a dry run
//   INVENTORY_EXCLUDED_IDS, INVENTORY_MAX_DROP_RATIO, INVENTORY_SITE_URL
//
// Exit status: 0 success or dry run, 2 skipped (another run holds the lock), 1 failed (the last good snapshot
// is kept). The run record is printed as JSON on the last line.
import { createClient } from "@supabase/supabase-js";
import { runInventorySync } from "../src/server/inventory/engine.ts";
import { createSupabaseStore } from "../src/server/inventory/supabase-store.ts";
import { createSunoblackProvider } from "../src/server/inventory/providers/sunoblack.ts";
import { createSharetribeProvider } from "../src/server/inventory/providers/sharetribe.ts";
import { createIntegrationGet } from "../src/server/inventory/providers/sharetribe-integration.ts";
import {
  configuredProviderName,
  legacySiteUrl,
  sunoblackFeedUrl,
  syncDefaults,
} from "../src/server/inventory/settings.ts";
import { isSyncError } from "../src/server/inventory/model.ts";
import { CUSTOMER_BOOKING_FEE_PCT } from "../src/lib/pricing.ts";
import { NON_PUBLIC_LISTING_IDS } from "../src/lib/sitemap-rules.ts";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "1"];
  }),
);
const env = process.env;
const quiet = args.quiet === "1";

// The runner never opens a realtime channel, but supabase-js >= 2.108 resolves a WebSocket constructor when the
// client is built and throws on Node 20 (EAST; no native WebSocket). Same workaround as ops/host-lifecycle/src/db.ts.
class NoRealtimeTransport {
  constructor() {
    throw new Error("inventory-sync does not use Supabase realtime");
  }
}

function need(name) {
  const v = env[name]?.trim();
  if (!v) {
    console.error(`inventory-sync: ${name} is not set`);
    process.exit(1);
  }
  return v;
}

try {
  const providerName = configuredProviderName(env);
  const provider =
    providerName === "sunoblack"
      ? createSunoblackProvider({ feedUrl: sunoblackFeedUrl(env) })
      : createSharetribeProvider({
          get: createIntegrationGet({
            clientId: need("SHARETRIBE_INTEG_CLIENT_ID"),
            clientSecret: need("SHARETRIBE_INTEG_CLIENT_SECRET"),
          }),
          siteUrl: legacySiteUrl(env),
          feePct: CUSTOMER_BOOKING_FEE_PCT,
        });
  const db = createClient(need("SUPABASE_URL"), need("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: NoRealtimeTransport },
  });
  const defaults = syncDefaults(env, {
    nonPublicIds: NON_PUBLIC_LISTING_IDS,
    feePct: CUSTOMER_BOOKING_FEE_PCT,
  });
  const allowDropTo =
    args["allow-drop-to"] !== undefined && /^\d+$/.test(args["allow-drop-to"])
      ? Number(args["allow-drop-to"])
      : null;
  const run = await runInventorySync({
    ...defaults,
    provider,
    store: createSupabaseStore(db),
    mode: args.mode === "incremental" ? "incremental" : "full",
    dryRun: defaults.dryRun || args["dry-run"] === "1",
    allowDropTo,
    log: quiet
      ? undefined
      : (event, detail) =>
          console.error(`[inventory-sync] ${event} ${JSON.stringify(detail ?? {})}`),
  });
  console.log(JSON.stringify(run));
  process.exit(run.status === "failed" ? 1 : run.status === "skipped" ? 2 : 0);
} catch (err) {
  console.log(
    JSON.stringify({
      status: "failed",
      errorCode: isSyncError(err) ? err.code : "unexpected",
      errorMessage: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
}
