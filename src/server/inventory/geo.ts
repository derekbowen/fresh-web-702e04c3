/**
 * Structured US geography for inventory, independent of whether an SEO guide exists for a place: every listing
 * gets a city and state from the Census 2023 gazetteer (31,824 places), checked against its point. City pages
 * then match listings on city + state ("in {City}") and only fall back to distance, labelled "nearby"
 * (src/server/city-inventory.functions.ts).
 *
 * Pure module. The gazetteer is loaded lazily, once, so no page ever pays for it.
 */

export const US_STATE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
});

const NAME_TO_CODE = new Map(
  Object.entries(US_STATE_NAMES).map(([code, name]) => [name.toLowerCase(), code]),
);
const ZIP = /\s*\b\d{5}(-\d{4})?\b\s*/g;

/** A state code from "AZ", "Arizona" or "AZ 85001"; undefined otherwise. */
export function stateCodeOf(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const t = text.replace(ZIP, " ").trim();
  if (/^[A-Za-z]{2}$/.test(t) && Object.hasOwn(US_STATE_NAMES, t.toUpperCase()))
    return t.toUpperCase();
  return NAME_TO_CODE.get(t.toLowerCase());
}

/**
 * City and state from a formatted address ("1311 Lower Seguin Rd, Marion, TX 78124, USA"): the part before the
 * state part. Used transiently on the provider's data; the address itself is never stored.
 */
export function parseUsAddress(address: string | null | undefined): {
  city: string | null;
  stateCode: string | null;
} {
  if (!address) return { city: null, stateCode: null };
  const parts = address
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const tail = parts[i].replace(ZIP, " ").trim();
    if (!tail || /^(usa|us|united states( of america)?)$/i.test(tail)) continue;
    const code = stateCodeOf(tail);
    if (code === undefined) {
      // "Phoenix AZ" in one part
      const m = tail.match(/^(.*\S)\s+([A-Za-z]{2})$/);
      if (m && stateCodeOf(m[2])) return { city: cleanCity(m[1]), stateCode: m[2].toUpperCase() };
      continue;
    }
    const city = i > 0 ? cleanCity(parts[i - 1]) : null;
    return { city, stateCode: code };
  }
  return { city: null, stateCode: null };
}

function cleanCity(text: string): string | null {
  const c = text.replace(ZIP, " ").trim();
  return c.length >= 2 && !/\d/.test(c) ? c : null;
}

/** The key city pages match on: "Riverside, CA" / "riverside" -> "riverside" (same as normalizeCityKey). */
export function cityKey(city: string | null | undefined): string | null {
  if (!city) return null;
  const key = city
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return key || null;
}

/** Coordinates published or stored: 0.01° (about 1.1 km), never a host's exact point. */
export function roundCoord(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

export function km(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

type Place = { name: string; st: string; lat: number; lng: number; r: number };
type Gazetteer = { byName: Map<string, Place>; grid: Map<string, Place[]>; size: number };

let gazetteer: Promise<Gazetteer> | null = null;

/** The gazetteer, parsed once into a name index and a 1° grid. */
export function loadGazetteer(): Promise<Gazetteer> {
  gazetteer ??= import("./data/us-places.ts").then(({ US_PLACES }) => {
    const byName = new Map<string, Place>();
    const grid = new Map<string, Place[]>();
    let st = "";
    let size = 0;
    for (const line of US_PLACES.split("\n")) {
      if (line.startsWith("@")) {
        st = line.slice(1);
        continue;
      }
      const [name, lat100, lng100, r10] = line.split("|");
      const place = {
        name,
        st,
        lat: Number(lat100) / 100,
        lng: Number(lng100) / 100,
        r: Number(r10) / 10,
      };
      byName.set(`${name.toLowerCase()}|${st}`, place);
      const cell = `${Math.floor(place.lat)}|${Math.floor(place.lng)}`;
      const list = grid.get(cell);
      if (list) list.push(place);
      else grid.set(cell, [place]);
      size += 1;
    }
    return { byName, grid, size };
  });
  return gazetteer;
}

/**
 * The place a point is in or nearest to: inside a place's land-area circle, the one whose centre it is
 * relatively closest to; outside them all, the one whose edge is nearest. Undefined past 30 km from any edge.
 */
export function nearestPlace(
  g: Gazetteer,
  lat: number,
  lng: number,
): { place: Place; distanceKm: number } | undefined {
  let best: { place: Place; distanceKm: number; score: number } | undefined;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      for (const place of g.grid.get(`${Math.floor(lat) + dy}|${Math.floor(lng) + dx}`) ?? []) {
        const d = km(lat, lng, place.lat, place.lng);
        const score = d <= place.r ? d / place.r - 1 : d - place.r;
        if (best === undefined || score < best.score) best = { place, distanceKm: d, score };
      }
    }
  }
  if (best === undefined || best.distanceKm - best.place.r > 30) return undefined;
  return { place: best.place, distanceKm: best.distanceKm };
}

export type ResolvedLocation = {
  city: string | null;
  stateCode: string | null;
  country: string | null;
  source: "label" | "coordinates" | "address" | null;
};

/**
 * A listing's city and state. A city the provider names counts when the gazetteer knows it in that state and
 * its edge lies within 40 km of the point (or there is no point); its spelling becomes the gazetteer's. Else the
 * point decides. A provider city the gazetteer doesn't know stands only when there is no point to check it by.
 */
export function resolveLocation(
  g: Gazetteer,
  input: {
    city: string | null;
    stateCode: string | null;
    country: string | null;
    lat: number | null;
    lng: number | null;
    source: "label" | "address" | "coordinates" | null;
  },
): ResolvedLocation {
  const hasPoint =
    typeof input.lat === "number" &&
    typeof input.lng === "number" &&
    Number.isFinite(input.lat) &&
    Number.isFinite(input.lng);
  const st = input.stateCode ? (stateCodeOf(input.stateCode) ?? null) : null;
  if (input.city && st) {
    const named = g.byName.get(`${input.city.trim().toLowerCase()}|${st}`);
    if (
      named &&
      (!hasPoint ||
        km(input.lat as number, input.lng as number, named.lat, named.lng) - named.r <= 40)
    ) {
      return { city: named.name, stateCode: st, country: "US", source: input.source ?? "label" };
    }
  }
  if (hasPoint) {
    const near = nearestPlace(g, input.lat as number, input.lng as number);
    if (near)
      return {
        city: near.place.name,
        stateCode: near.place.st,
        country: "US",
        source: "coordinates",
      };
    // A point outside the US, or far from any US place: no US city or state is claimed for it.
    return {
      city: null,
      stateCode: null,
      country:
        input.country && !/^(us|usa|united states)$/i.test(input.country) ? input.country : null,
      source: null,
    };
  }
  if (input.city && st)
    return { city: input.city.trim(), stateCode: st, country: "US", source: input.source };
  if (st) return { city: null, stateCode: st, country: "US", source: input.source };
  return { city: null, stateCode: null, country: input.country ?? null, source: null };
}
