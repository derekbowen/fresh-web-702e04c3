/**
 * The provider-independent inventory model: one listing as the SEO engine needs it, whichever marketplace it
 * came from (Sharetribe today, Sunoblack after the switch). Nothing in it is private: no street address, no
 * host or account id, no booking data, and coordinates are rounded to 0.01° (about 1 km).
 *
 * Pure module: no "@/" imports, so the engine and its tests run under plain `node --test`.
 */

export type ProviderName = "sharetribe" | "sunoblack";

export type InventoryListing = {
  provider: ProviderName;
  /** The provider's permanent listing id (a Sharetribe UUID, or a Sunoblack id such as "pool-3b3f3d"). */
  providerId: string;
  /** Path segment the old Sharetribe URLs carry (/l/{slug}/{id}); null for providers whose URL is /l/{id}. */
  slug: string | null;
  /** The listing's canonical public URL on its marketplace. */
  url: string | null;
  title: string;
  description: string;
  category: string | null;
  listingType: string | null;
  /** Public photo URLs, in the host's order; the first is the card image. */
  images: string[];
  /** The host's price per unit, minor units. */
  priceAmountCents: number | null;
  /** What a guest pays per unit, the guest fee included. */
  customerPriceCents: number | null;
  currency: string | null;
  unit: string | null;
  maxGuests: number | null;
  /** Amenity codes (the same snake_case codes on both marketplaces: "heated", "wifi", ...). */
  amenities: string[];
  waterType: string | null;
  ratingAverage: number | null;
  reviewCount: number;
  city: string | null;
  stateCode: string | null;
  country: string | null;
  /** How the city was decided: "label" (the host's place name, checked against the point), "coordinates", or null. */
  locationSource: "label" | "coordinates" | "address" | null;
  latitude: number | null;
  longitude: number | null;
  createdAt: string | null;
  updatedAt: string | null;
};

/** One page from a provider. A page is whole or the provider throws: never a partial page. */
export type ProviderPage = {
  listings: InventoryListing[];
  /** Ids the provider confirms are still published but did not send in full (incremental reads). */
  unchanged: string[];
  /** Published listings the provider reported at the start of the walk, when it reports one. */
  total?: number;
  /** Records the provider received but could not map; their ids still count as present. */
  rejected: { providerId: string | null; reason: string }[];
};

export type ReadOptions = {
  /** Incremental: only listings changed since this time come in full, the rest as `unchanged`. */
  since?: string | null;
};

export interface InventoryProvider {
  readonly name: ProviderName;
  /** Whether `since` is honoured (else every read is a full read). */
  readonly incremental: boolean;
  /** Every published listing, page by page. Throws a SyncError on anything that leaves the walk unproven. */
  pages(options?: ReadOptions): AsyncGenerator<ProviderPage>;
}

export type SyncErrorCode =
  | "unavailable" // network, 5xx, 429, timeouts after retries
  | "restart" // the provider's listings moved under the cursor
  | "malformed" // a page that does not match the contract
  | "incomplete" // pagination ended early, looped, or fell short of the reported total
  | "reduction" // the walk is complete but far smaller than the last good snapshot
  | "config" // missing or invalid configuration
  | "store"; // the database refused a read or write

export class SyncError extends Error {
  code: SyncErrorCode;
  detail: Record<string, unknown>;
  constructor(code: SyncErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "SyncError";
    this.code = code;
    this.detail = detail;
  }
}

export function isSyncError(err: unknown): err is SyncError {
  return (
    err instanceof Error && err.name === "SyncError" && typeof (err as SyncError).code === "string"
  );
}
