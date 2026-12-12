/**
 * Sunoblack provider: reads the marketplace's PRNM Inventory API, version 1 (/feeds/v1/inventory.json, contract
 * in the Sunoblack repo's docs/INVENTORY-FEED.md). Every page is checked against the contract before any of it
 * is used; a page that isn't version 1, isn't the right shape, or points back at a page already read stops the
 * walk. Pure module.
 */
import { getJsonWithRetry, type RetryOptions } from "../http.ts";
import { roundCoord } from "../geo.ts";
import {
  SyncError,
  type InventoryListing,
  type InventoryProvider,
  type ProviderPage,
  type ReadOptions,
} from "../model.ts";

export type SunoblackOptions = RetryOptions & {
  /** The feed's first page, e.g. https://www.poolrentalnearme.com/feeds/v1/inventory.json */
  feedUrl: string;
  /** Upper bound on pages in one walk (15 listings a page: 10,000 pages is 150,000 listings). */
  maxPages?: number;
};

export function createSunoblackProvider(options: SunoblackOptions): InventoryProvider {
  if (!/^https:\/\/[^/]+\/.+/.test(options.feedUrl))
    throw new SyncError("config", "SUNOBLACK_FEED_URL must be the feed's https address");
  const maxPages = options.maxPages ?? 10_000;
  return {
    name: "sunoblack",
    incremental: true,
    async *pages(read: ReadOptions = {}): AsyncGenerator<ProviderPage> {
      const first = new URL(options.feedUrl);
      if (read.since) first.searchParams.set("since", read.since);
      const origin = first.origin;
      const visited = new Set<string>();
      let url: string | null = first.toString();
      let n = 0;
      while (url !== null) {
        if (visited.has(url))
          throw new SyncError(
            "incomplete",
            "The feed's next page points back at a page already read",
            { page: n },
          );
        visited.add(url);
        n += 1;
        if (n > maxPages)
          throw new SyncError("incomplete", `The feed ran past ${maxPages} pages`, { page: n });
        const body = await getJsonWithRetry(url, options);
        const page = checkPage(body, n);
        if (page.next !== null && new URL(page.next).origin !== origin)
          throw new SyncError("malformed", "The feed's next page is on another host", { page: n });
        if (page.next === null && page.complete !== true)
          throw new SyncError("incomplete", "The feed ended without saying it was complete", {
            page: n,
          });
        const listings: InventoryListing[] = [];
        const rejected: ProviderPage["rejected"] = [];
        for (const raw of page.listings) {
          try {
            listings.push(toListing(raw));
          } catch (err) {
            rejected.push({
              providerId: typeof raw?.id === "string" ? raw.id : null,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
        yield {
          listings,
          unchanged: page.unchanged,
          rejected,
          ...(typeof page.total === "number" ? { total: page.total } : {}),
        };
        url = page.next;
      }
    },
  };
}

type FeedPage = {
  listings: any[];
  unchanged: string[];
  total?: number;
  next: string | null;
  complete: boolean;
};

function checkPage(body: unknown, n: number): FeedPage {
  const b = body as Record<string, unknown> | null;
  if (b === null || typeof b !== "object")
    throw new SyncError("malformed", "The feed page isn't an object", { page: n });
  if (b.version !== 1)
    throw new SyncError(
      "malformed",
      `The feed is version ${String(b.version)}; this engine reads version 1`,
      { page: n },
    );
  if (!Array.isArray(b.listings))
    throw new SyncError("malformed", "The feed page has no listings array", { page: n });
  if (b.next !== null && typeof b.next !== "string")
    throw new SyncError("malformed", "The feed page's next is neither an address nor null", {
      page: n,
    });
  if (typeof b.complete !== "boolean")
    throw new SyncError("malformed", "The feed page doesn't say whether it is complete", {
      page: n,
    });
  if (b.complete !== (b.next === null))
    throw new SyncError("malformed", "The feed page's complete and next disagree", { page: n });
  const unchanged = b.unchanged === undefined ? [] : b.unchanged;
  if (!Array.isArray(unchanged) || !unchanged.every((id) => typeof id === "string" && id !== ""))
    throw new SyncError("malformed", "The feed page's unchanged list is malformed", { page: n });
  if (b.total !== undefined && !(Number.isInteger(b.total) && (b.total as number) >= 0))
    throw new SyncError("malformed", "The feed page's total is malformed", { page: n });
  return {
    listings: b.listings,
    unchanged: unchanged as string[],
    total: b.total as number | undefined,
    next: b.next as string | null,
    complete: b.complete,
  };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const int = (v: unknown): number | null => (Number.isInteger(v) ? (v as number) : null);

/** One v1 record to the inventory model; throws on a record that can't be one. */
export function toListing(r: any): InventoryListing {
  if (r === null || typeof r !== "object") throw new Error("record is not an object");
  const id = str(r.id);
  if (id === null) throw new Error("record has no id");
  if (typeof r.title !== "string") throw new Error("record has no title");
  const price = r.price ?? {};
  const loc = r.location ?? {};
  return {
    provider: "sunoblack",
    providerId: id,
    slug: null,
    url: str(r.url),
    title: r.title,
    description: typeof r.description === "string" ? r.description : "",
    category: str(r.category),
    listingType: str(r.listingType?.key),
    images: Array.isArray(r.images)
      ? r.images
          .map((img: any) => img?.url)
          .filter((u: unknown): u is string => typeof u === "string" && u !== "")
      : [],
    priceAmountCents: int(price.amountCents),
    customerPriceCents: int(price.customerCents),
    currency: str(price.currency),
    unit: str(price.unit),
    maxGuests: int(r.maxGuests),
    amenities: Array.isArray(r.amenities)
      ? r.amenities
          .map((a: any) => a?.key)
          .filter((k: unknown): k is string => typeof k === "string" && k !== "")
      : [],
    waterType: str(r.waterType?.key),
    ratingAverage: typeof r.rating?.average === "number" ? r.rating.average : null,
    reviewCount: int(r.rating?.count) ?? 0,
    city: str(loc.city),
    stateCode: str(loc.stateCode),
    country: str(loc.country),
    locationSource: loc.source === "label" || loc.source === "coordinates" ? loc.source : null,
    latitude: roundCoord(loc.lat),
    longitude: roundCoord(loc.lng),
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt),
  };
}
