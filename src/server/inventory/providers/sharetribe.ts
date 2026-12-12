/**
 * Sharetribe provider (current production): every published listing from the Integration API's
 * /listings/query, walked oldest first by createdAt (immutable), so the walk is stable while listings are added
 * and never meets the API's 10,000-result pagination limit. The address is read only to find the city and state
 * and is never stored; the point is rounded to 0.01°; the author is never read. Pure module: the HTTP call is
 * injected (src/server/inventory/config.server.ts passes the existing integrationGet).
 */
import { retryCall, type RetryOptions } from "../http.ts";
import { parseUsAddress, roundCoord, stateCodeOf } from "../geo.ts";
import { expectedCustomerCents } from "../validate.ts";
import {
  SyncError,
  type InventoryListing,
  type InventoryProvider,
  type ProviderPage,
} from "../model.ts";

export type IntegrationGet = (
  path: string,
  query: Record<string, string | number | boolean | undefined>,
) => Promise<any>;

export type SharetribeOptions = Omit<RetryOptions, "fetch" | "headers" | "timeoutMs"> & {
  get: IntegrationGet;
  /** Origin the old listing URLs live on (/l/{slug}/{id}). */
  siteUrl: string;
  feePct: number;
  perPage?: number;
  maxPages?: number;
};

export function createSharetribeProvider(options: SharetribeOptions): InventoryProvider {
  const perPage = options.perPage ?? 100;
  const maxPages = options.maxPages ?? 5_000;
  return {
    name: "sharetribe",
    incremental: false,
    async *pages(): AsyncGenerator<ProviderPage> {
      const seen = new Set<string>();
      let createdAtStart: string | undefined;
      let n = 0;
      for (;;) {
        n += 1;
        if (n > maxPages)
          throw new SyncError("incomplete", `Sharetribe ran past ${maxPages} pages`, { page: n });
        const resp = await retryCall(
          `Sharetribe /listings/query page ${n}`,
          () =>
            options.get("/listings/query", {
              states: "published",
              include: "images",
              "fields.image": "variants.default,variants.landscape-crop,variants.landscape-crop2x",
              sort: "-createdAt",
              perPage,
              page: 1,
              createdAtStart,
            }),
          options,
        );
        if (resp === null || typeof resp !== "object" || !Array.isArray(resp.data))
          throw new SyncError("malformed", "Sharetribe returned no data array", { page: n });
        const data: any[] = resp.data;
        const total =
          n === 1 && Number.isInteger(resp.meta?.totalItems)
            ? (resp.meta.totalItems as number)
            : undefined;
        const listings: InventoryListing[] = [];
        const rejected: ProviderPage["rejected"] = [];
        let fresh = 0;
        let last: string | undefined;
        for (const item of data) {
          const id =
            typeof item?.id === "string"
              ? item.id
              : typeof item?.id?.uuid === "string"
                ? item.id.uuid
                : null;
          const createdAt = item?.attributes?.createdAt;
          if (typeof createdAt === "string") last = createdAt;
          if (id === null) {
            rejected.push({ providerId: null, reason: "record has no id" });
            continue;
          }
          if (seen.has(id)) continue; // createdAtStart is inclusive: the boundary listing comes twice
          seen.add(id);
          fresh += 1;
          if (
            item.attributes?.deleted === true ||
            (item.attributes?.state && item.attributes.state !== "published")
          )
            continue;
          try {
            listings.push(toListing(item, resp.included, options));
          } catch (err) {
            rejected.push({
              providerId: id,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
        yield { listings, unchanged: [], rejected, ...(total !== undefined ? { total } : {}) };
        if (data.length < perPage) return;
        if (fresh === 0 || last === undefined || last === createdAtStart) {
          throw new SyncError(
            "incomplete",
            "Sharetribe pagination made no progress (a full page of listings already read)",
            { page: n },
          );
        }
        createdAtStart = last;
      }
    },
  };
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || "listing"
  );
}

function images(listing: any, included: any[] | undefined): string[] {
  const refs: any[] = listing.relationships?.images?.data ?? [];
  if (!Array.isArray(included) || refs.length === 0) return [];
  const urls: string[] = [];
  for (const ref of refs) {
    const img = included.find(
      (x) => x?.type === "image" && (x.id === ref.id || x.id?.uuid === ref.id?.uuid),
    );
    const v = img?.attributes?.variants ?? {};
    const url =
      v["landscape-crop2x"]?.url ||
      v["landscape-crop"]?.url ||
      v["default"]?.url ||
      (Object.values(v)[0] as any)?.url;
    if (typeof url === "string" && url !== "") urls.push(url);
  }
  return urls;
}

/** A Sharetribe listing to the inventory model (the same fields the existing sync reads, minus the private ones). */
export function toListing(
  listing: any,
  included: any[] | undefined,
  options: { siteUrl: string; feePct: number },
): InventoryListing {
  const a = listing.attributes ?? {};
  const pd = (a.publicData ?? {}) as Record<string, any>;
  const id: string = typeof listing.id === "string" ? listing.id : listing.id.uuid;
  if (typeof a.title !== "string") throw new Error("record has no title");
  const slug = slugify(`${a.title}-${id.slice(0, 8)}`);
  const address: string | null =
    pd.address?.formatted ?? pd.location?.address ?? pd.fullAddress ?? null;
  const parsed = parseUsAddress(address);
  const rawState: unknown =
    pd.state ?? pd.stateCode ?? pd.location?.state ?? pd.address?.state ?? null;
  const discreteCity: string | null = pd.city ?? pd.location?.city ?? pd.address?.city ?? null;
  const stateCode =
    (typeof rawState === "string" ? stateCodeOf(rawState) : undefined) ?? parsed.stateCode;
  const amount = Number.isInteger(a.price?.amount) ? (a.price.amount as number) : null;
  const capacity =
    typeof pd.capacity === "number"
      ? pd.capacity
      : typeof pd.maxGuests === "number"
        ? pd.maxGuests
        : null;
  const water = pd.water_type ?? pd.waterType ?? null;
  return {
    provider: "sharetribe",
    providerId: id,
    slug,
    url: `${options.siteUrl.replace(/\/$/, "")}/l/${slug}/${id}`,
    title: a.title,
    description: typeof a.description === "string" ? a.description : "",
    category:
      typeof (pd.category ?? pd.listingType ?? pd.type) === "string"
        ? (pd.category ?? pd.listingType ?? pd.type)
        : null,
    listingType: typeof pd.listingType === "string" ? pd.listingType : null,
    images: images(listing, included),
    priceAmountCents: amount,
    customerPriceCents:
      amount === null || amount <= 0 ? null : expectedCustomerCents(amount, options.feePct),
    currency: typeof a.price?.currency === "string" ? a.price.currency : null,
    unit: null,
    maxGuests:
      capacity !== null && Number.isFinite(capacity) && capacity >= 1 ? Math.floor(capacity) : null,
    amenities: Array.isArray(pd.poolAmenities)
      ? pd.poolAmenities.filter((v: unknown): v is string => typeof v === "string")
      : [],
    waterType: typeof water === "string" && water !== "" ? water : null,
    ratingAverage: null,
    reviewCount: 0,
    city:
      (typeof discreteCity === "string" && discreteCity.trim() !== ""
        ? discreteCity.trim()
        : null) ?? parsed.city,
    stateCode: stateCode ?? null,
    country: typeof pd.address?.country === "string" ? pd.address.country : null,
    locationSource: discreteCity ? "label" : parsed.city ? "address" : null,
    latitude: roundCoord(a.geolocation?.lat),
    longitude: roundCoord(a.geolocation?.lng),
    createdAt: typeof a.createdAt === "string" ? a.createdAt : null,
    updatedAt: null,
  };
}
