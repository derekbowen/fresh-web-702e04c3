/**
 * Where the public pages read listings from, and how they link to one.
 *
 *   INVENTORY_READ_SOURCE  synced_listings (default: the existing Sharetribe mirror, unchanged behaviour)
 *                          | inventory (the sync engine's inventory_listings_compat view, same columns)
 *
 * The view has exactly synced_listings' columns, so every reader keeps its queries; only the table name moves.
 * Reverting is setting the variable back. Pure module, in src/lib so that server-function files may import it
 * (the build keeps src/server/** out of the browser bundle).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../integrations/supabase/types.ts";

export type InventoryReadSource = "synced_listings" | "inventory_listings_compat";

export function inventoryReadSource(
  env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env,
): InventoryReadSource {
  return (env.INVENTORY_READ_SOURCE ?? "").trim().toLowerCase() === "inventory"
    ? "inventory_listings_compat"
    : "synced_listings";
}

/**
 * `client.from(<listings source>)`, typed as synced_listings (the view's columns are the same). Use it wherever a
 * public page reads listings.
 */
export function fromInventory(client: SupabaseClient<Database>) {
  return client.from(inventoryReadSource() as "synced_listings");
}

export { listingPath } from "./listing-path.ts";
