// The demo's sites. All data is fictional; the three-letter codes are only airport-style labels.
export interface SiteInfo {
  code: string;
  city: string;
  /** Cabinet height in rack units. SEA04 uses 48 RU cabinets; SJC01 and SFO02 use 42 RU, as in the rack elevation example. */
  rackUnits: number;
  blurb: string;
}

export const SITES: SiteInfo[] = [
  { code: "SEA04", city: "Seattle", rackUnits: 48, blurb: "20 cabinets: CPU, storage, and two GPU pods" },
  { code: "SJC01", city: "San Jose", rackUnits: 42, blurb: "10 cabinets: network core and Gen 12 / Gen 13 compute" },
  { code: "SFO02", city: "San Francisco", rackUnits: 42, blurb: "16 cabinets: network core, compute, and 6 GPU cluster cabinets" },
];

export const DEFAULT_SITE = "SEA04";

/** Cabinet height for a site code. Codes that are not listed behave like the default site. */
export function rackUnitsFor(site: string): number {
  return SITES.find((s) => s.code === site.toUpperCase())?.rackUnits ?? 48;
}
