// DCIM import. The agent's asset records, and the rack elevations drawn from them, come from a
// dcTrack-style export: one item per device with Name, Serial Number, IP Address, Hostname, Cabinet,
// U Position, and RU Height. Every import is validated before it replaces the site's records.
import type { Asset, DeviceKind } from "./logic";

/** Rack height for every cabinet at the site. */
export const RACK_UNITS = 48;

/** One device as it appears in a dcTrack-style export. Numbers may arrive as strings. */
export interface DcimItem {
  "Name": string;
  "Class"?: string; // GPU Server, Server, Storage, Network, Management, or Passive (default Server)
  "Row"?: string | null; // the row or aisle the cabinet is in, e.g. A
  "Serial Number": string;
  "IP Address"?: string | null;
  "Hostname"?: string | null; // required except for Passive items such as patch panels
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

/** Limits that keep a bad or hostile import from flooding a site. */
export const MAX_ITEMS = 500;
export const MAX_FIELD_LENGTH = 120;

const int = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) ? n : null;
};
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
/** Maps the DCIM Class to the agent's device kind. Accepts a few common spellings. */
const CLASS_MAP: Record<string, DeviceKind> = {
  "gpu server": "gpu", gpu: "gpu",
  server: "compute", "cpu server": "compute", compute: "compute",
  storage: "storage", "storage server": "storage",
  network: "network", switch: "network",
  management: "management", console: "management", kvm: "management",
  passive: "passive", "patch panel": "passive",
};
export const DCIM_CLASSES = ["GPU Server", "Server", "Storage", "Network", "Management", "Passive"];

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** Validates a DCIM export and maps it to the agent's asset records. Any error rejects the whole import. */
export function importDcim(items: unknown, site: string, rackUnits: number = RACK_UNITS): DcimImport {
  const errors: string[] = [];
  if (!Array.isArray(items) || items.length === 0) return { assets: [], errors: ["The export must be a non-empty list of items."] };
  if (items.length > MAX_ITEMS) return { assets: [], errors: [`The export has ${items.length} items; the limit is ${MAX_ITEMS} per site.`] };
  const assets: Asset[] = [];
  const seen = { serial: new Set<string>(), hostname: new Set<string>(), name: new Set<string>() };
  const occupied = new Map<string, string>(); // "rack:ru" -> item name

  items.forEach((raw, i) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const name = str(item["Name"]);
    const label = name || `item ${i + 1}`;
    const classText = str(item["Class"]) || "Server";
    const kind = CLASS_MAP[classText.toLowerCase()];
    const serial = str(item["Serial Number"]).toUpperCase();
    const hostname = str(item["Hostname"]).toLowerCase();
    const cabinet = str(item["Cabinet"]);
    const row = str(item["Row"]).toUpperCase();
    const make = str(item["Make"]);
    const model = str(item["Model"]);
    const ip = str(item["IP Address"]) || null;
    const warranty = str(item["Warranty End"]);
    const u = int(item["U Position"]);
    const height = int(item["RU Height"]);
    const rack = int(cabinet.match(/R(\d{1,3})$/i)?.[1]);

    const required: [string, string][] = [["Name", name], ["Serial Number", serial], ["Cabinet", cabinet], ["Make", make], ["Model", model]];
    if (kind !== "passive") required.push(["Hostname", hostname]); // patch panels have no hostname
    if (row.length > 20) errors.push(`${label.slice(0, 40)}: Row longer than 20 characters.`);
    const tooLong = ([["Name", name], ["Serial Number", serial], ["Hostname", hostname], ["Cabinet", cabinet], ["Make", make], ["Model", model]] as const)
      .filter(([, v]) => v.length > MAX_FIELD_LENGTH).map(([k]) => k);
    if (tooLong.length) errors.push(`${label.slice(0, 40)}: ${tooLong.join(", ")} longer than ${MAX_FIELD_LENGTH} characters.`);
    const missing = required.filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) errors.push(`${label}: missing ${missing.join(", ")}.`);
    if (!kind) errors.push(`${label}: Class "${classText}" should be one of ${DCIM_CLASSES.join(", ")}.`);
    const cabinetSite = cabinet.match(/^([A-Za-z]{3}\d{2})-/)?.[1];
    if (cabinetSite && cabinetSite.toUpperCase() !== site.toUpperCase()) {
      errors.push(`${label}: cabinet "${cabinet}" belongs to ${cabinetSite.toUpperCase()}, but this import is for ${site.toUpperCase()}.`);
    }
    if (cabinet && rack == null) errors.push(`${label}: cabinet "${cabinet}" should end in R<number>, for example ${site.toUpperCase()}-R12.`);
    if (u == null || u < 1 || u > rackUnits) errors.push(`${label}: U Position must be a whole number from 1 to ${rackUnits}.`);
    if (height == null || height < 1 || height > rackUnits) errors.push(`${label}: RU Height must be a whole number from 1 to ${rackUnits}.`);
    if (u != null && height != null && u >= 1 && height >= 1 && u + height - 1 > rackUnits) {
      errors.push(`${label}: U${u} plus ${height} RU runs past the top of a ${rackUnits} RU rack.`);
    }
    if (ip && !IPV4.test(ip)) errors.push(`${label}: "${ip}" is not a valid IPv4 address.`);
    if (warranty && Number.isNaN(Date.parse(warranty))) errors.push(`${label}: Warranty End "${warranty}" is not a date (YYYY-MM-DD).`);
    for (const [key, value] of [["serial", serial], ["hostname", hostname], ["name", name]] as const) {
      if (!value) continue;
      if (seen[key].has(value)) errors.push(`${label}: duplicate ${key === "serial" ? "Serial Number" : key === "name" ? "Name" : "Hostname"} ${value}.`);
      seen[key].add(value);
    }
    if (rack != null && u != null && height != null && u >= 1 && u + height - 1 <= rackUnits) {
      for (let ru = u; ru < u + height; ru++) {
        const other = occupied.get(`${rack}:${ru}`);
        if (other) {
          errors.push(`${label}: overlaps ${other} at ${cabinet} U${ru}.`);
          break;
        }
        occupied.set(`${rack}:${ru}`, label);
      }
    }
    if (rack != null && u != null && height != null && kind) {
      assets.push({ serial, hostname, kind, name, ip, rack, row, u, height, model, vendor: make, status: "in_service", warranty_end: warranty });
    }
  });

  return errors.length ? { assets: [], errors } : { assets, errors };
}
