/**
 * A listing's path: /l/{slug}/{uuid} for a Sharetribe listing (its URL today, unchanged), /l/{id} for a Sunoblack
 * listing (the new marketplace's own listing URL, served on the same domain after the switch). Client-safe.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function listingPath(
  slug: string | null | undefined,
  id: string | null | undefined,
): string {
  const key = id ?? "";
  if (UUID.test(key)) return `/l/${slug}/${key}`;
  return `/l/${encodeURIComponent(key)}`;
}
