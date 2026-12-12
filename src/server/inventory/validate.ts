/**
 * Checks on every listing a provider sends, the rules that keep test and configuration listings off public
 * pages, the guest-price check against the booking engine's fee, and the change hash. Pure module.
 */
import type { InventoryListing } from "./model.ts";

/** Problems with one record; empty when it may be stored. */
export function validateListing(l: InventoryListing): string[] {
  const problems: string[] = [];
  if (typeof l.providerId !== "string" || l.providerId.trim() === "" || l.providerId.length > 200)
    problems.push("id");
  if (typeof l.title !== "string" || l.title.trim() === "") problems.push("title");
  for (const [key, value] of [
    ["priceAmountCents", l.priceAmountCents],
    ["customerPriceCents", l.customerPriceCents],
  ] as const) {
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > 100_000_000))
      problems.push(key);
  }
  if (
    l.customerPriceCents !== null &&
    l.priceAmountCents !== null &&
    l.customerPriceCents < l.priceAmountCents
  )
    problems.push("customerPriceCents<priceAmountCents");
  if (l.currency !== null && !/^[A-Z]{3}$/.test(l.currency)) problems.push("currency");
  if (l.latitude !== null && !(Number.isFinite(l.latitude) && Math.abs(l.latitude) <= 90))
    problems.push("latitude");
  if (l.longitude !== null && !(Number.isFinite(l.longitude) && Math.abs(l.longitude) <= 180))
    problems.push("longitude");
  if ((l.latitude === null) !== (l.longitude === null)) problems.push("half a point");
  if (
    !Array.isArray(l.images) ||
    l.images.some((u) => typeof u !== "string" || !/^https?:\/\//.test(u))
  )
    problems.push("images");
  if (!Array.isArray(l.amenities) || l.amenities.some((a) => typeof a !== "string"))
    problems.push("amenities");
  if (
    l.maxGuests !== null &&
    (!Number.isInteger(l.maxGuests) || l.maxGuests < 1 || l.maxGuests > 10_000)
  )
    problems.push("maxGuests");
  if (!Number.isInteger(l.reviewCount) || l.reviewCount < 0) problems.push("reviewCount");
  if (
    l.ratingAverage !== null &&
    !(Number.isFinite(l.ratingAverage) && l.ratingAverage >= 0 && l.ratingAverage <= 5)
  )
    problems.push("ratingAverage");
  for (const [key, value] of [
    ["createdAt", l.createdAt],
    ["updatedAt", l.updatedAt],
  ] as const) {
    if (value !== null && !Number.isFinite(Date.parse(value))) problems.push(key);
  }
  if (l.url !== null && !/^https?:\/\//.test(l.url)) problems.push("url");
  return problems;
}

/** Titles that mark a listing as a marketplace test or configuration record, not a pool for guests. */
const CONFIG_TITLE = /\b(config(uration)? listing|do not delete)\b/i;
const TEST_TITLE = /\b(test|demo|dummy|sample listing|placeholder)\b/i;

export type Exclusion = "excluded_id" | "config_listing" | "test_listing" | null;

/**
 * Why a listing stays off every public page, or null. Excluded listings are still stored (and still count as
 * present, so they are never "missing"); the public view simply never shows them.
 */
export function exclusionReason(
  l: InventoryListing,
  excludedIds: ReadonlySet<string> = new Set(),
): Exclusion {
  if (excludedIds.has(l.providerId.toLowerCase())) return "excluded_id";
  const title = l.title.trim();
  if (CONFIG_TITLE.test(title) || /config-listing|do-not-delete/.test(l.slug ?? ""))
    return "config_listing";
  if (TEST_TITLE.test(title)) return "test_listing";
  const letters = title.replace(/[^A-Za-z]/g, "");
  // "yo", "hi", "tttttt": no pool is called that.
  if (letters.length <= 2 || /^(.)\1+$/i.test(letters)) return "test_listing";
  return null;
}

/**
 * The guest price the booking engine charges for a host price: the guest fee in integer minor units, rounded
 * half up (the same arithmetic as src/lib/pricing.ts allInCents and the marketplace's checkout).
 */
export function expectedCustomerCents(amountCents: number, feePct: number): number {
  const b = Math.round(amountCents);
  return b + Math.floor((b * feePct + 50) / 100);
}

/** A stable content hash (cyrb53) of everything a page could show: a change in any field is a change. */
export function contentHash(l: InventoryListing): string {
  const s = JSON.stringify([
    l.slug,
    l.url,
    l.title,
    l.description,
    l.category,
    l.listingType,
    l.images,
    l.priceAmountCents,
    l.customerPriceCents,
    l.currency,
    l.unit,
    l.maxGuests,
    l.amenities,
    l.waterType,
    l.ratingAverage,
    l.reviewCount,
    l.city,
    l.stateCode,
    l.country,
    l.locationSource,
    l.latitude,
    l.longitude,
    l.createdAt,
    l.updatedAt,
  ]);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
