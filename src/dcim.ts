// DCIM import. The agent's asset records, and the rack elevations drawn from them, come from a
// dcTrack-style export: one item per device with Name, Serial Number, IP Address, Hostname, Cabinet,
// U Position, and RU Height. Every import is validated before it replaces the site's records.
import type { Asset } from "./logic";

/** Rack height for every cabinet at the site. */
export const RACK_UNITS = 48;

/** One device as it appears in a dcTrack-style export. Numbers may arrive as strings. */
export interface DcimItem {
  "Name": string;
  "Serial Number": string;
  "IP Address"?: string | null;
  "Hostname": string;
  "Cabinet": string; // e.g. SEA04-R12
  "U Position": number | string; // lowest RU the device occupies, 1 = bottom of the rack
  "RU Height": number | string;
  "Make": string;
  "Model": string;
  "Warranty End"?: string | null; // YYYY-MM-DD
}

export interface DcimImport {
  assets: Asset[];
  errors: string[];
}

const int = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) ? n : null;
};
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** Validates a DCIM export and maps it to the agent's asset records. Any error rejects the whole import. */
export function importDcim(items: unknown, site: string): DcimImport {
  const errors: string[] = [];
  if (!Array.isArray(items) || items.length === 0) return { assets: [], errors: ["The export must be a non-empty list of items."] };
  const assets: Asset[] = [];
  const seen = { serial: new Set<string>(), hostname: new Set<string>(), name: new Set<string>() };
  const occupied = new Map<string, string>(); // "rack:ru" -> item name

  items.forEach((raw, i) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const name = str(item["Name"]);
    const label = name || `item ${i + 1}`;
    const serial = str(item["Serial Number"]).toUpperCase();
    const hostname = str(item["Hostname"]).toLowerCase();
    const cabinet = str(item["Cabinet"]);
    const make = str(item["Make"]);
    const model = str(item["Model"]);
    const ip = str(item["IP Address"]) || null;
    const warranty = str(item["Warranty End"]);
    const u = int(item["U Position"]);
    const height = int(item["RU Height"]);
    const rack = int(cabinet.match(/R(\d{1,3})$/i)?.[1]);

    const missing = (
      [["Name", name], ["Serial Number", serial], ["Hostname", hostname], ["Cabinet", cabinet], ["Make", make], ["Model", model]] as const
    ).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) errors.push(`${label}: missing ${missing.join(", ")}.`);
    if (cabinet && rack == null) errors.push(`${label}: cabinet "${cabinet}" should end in R<number>, for example ${site.toUpperCase()}-R12.`);
    if (u == null || u < 1 || u > RACK_UNITS) errors.push(`${label}: U Position must be a whole number from 1 to ${RACK_UNITS}.`);
    if (height == null || height < 1 || height > RACK_UNITS) errors.push(`${label}: RU Height must be a whole number from 1 to ${RACK_UNITS}.`);
    if (u != null && height != null && u >= 1 && height >= 1 && u + height - 1 > RACK_UNITS) {
      errors.push(`${label}: U${u} plus ${height} RU runs past the top of a ${RACK_UNITS} RU rack.`);
    }
    if (ip && !IPV4.test(ip)) errors.push(`${label}: "${ip}" is not a valid IPv4 address.`);
    if (warranty && Number.isNaN(Date.parse(warranty))) errors.push(`${label}: Warranty End "${warranty}" is not a date (YYYY-MM-DD).`);
    for (const [key, value] of [["serial", serial], ["hostname", hostname], ["name", name]] as const) {
      if (!value) continue;
      if (seen[key].has(value)) errors.push(`${label}: duplicate ${key === "serial" ? "Serial Number" : key === "name" ? "Name" : "Hostname"} ${value}.`);
      seen[key].add(value);
    }
    if (rack != null && u != null && height != null && u >= 1 && u + height - 1 <= RACK_UNITS) {
      for (let ru = u; ru < u + height; ru++) {
        const other = occupied.get(`${rack}:${ru}`);
        if (other) {
          errors.push(`${label}: overlaps ${other} at ${cabinet} U${ru}.`);
          break;
        }
        occupied.set(`${rack}:${ru}`, label);
      }
    }
    if (rack != null && u != null && height != null) {
      assets.push({ serial, hostname, name, ip, rack, u, height, model, vendor: make, status: "in_service", warranty_end: warranty });
    }
  });

  return errors.length ? { assets: [], errors } : { assets, errors };
}
