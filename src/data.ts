// Mock site data. Fictional site, serials, and vendors: no real company data.
import { importDcim, type DcimItem } from "./dcim";
import type { Asset, PartType } from "./logic";

const MODELS = [
  { make: "Dell", model: "PowerEdge R760", height: 2, role: "CMP" },
  { make: "Supermicro", model: "SYS-821GE-TNHR (8x H100)", height: 4, role: "GPU" },
] as const;

/**
 * A mock dcTrack-style export for one site: 4 cabinets of 48 RU. Cabinets R10-R12 hold 2U compute
 * nodes, R13 holds 4U GPU nodes. IPs are management (BMC) addresses on a fictional 10.40.x.x network.
 */
export function mockDcimExport(site: string): DcimItem[] {
  const S = site.toUpperCase();
  const items: DcimItem[] = [];
  let n = 1;
  for (const rack of [10, 11, 12, 13]) {
    const m = rack === 13 ? MODELS[1] : MODELS[0];
    const positions = rack === 13 ? [2, 6, 10, 14, 18] : [2, 4, 6, 8, 10, 12, 14, 16, 18, 20];
    for (const u of positions) {
      items.push({
        "Name": `${m.role}-${S}-${String(n).padStart(3, "0")}`,
        "Serial Number": `SN-${S}${String(n).padStart(4, "0")}`,
        "IP Address": `10.40.${rack}.${u}`,
        "Hostname": `${site.toLowerCase()}-r${rack}-u${u}`,
        "Cabinet": `${S}-R${rack}`,
        "U Position": u,
        "RU Height": m.height,
        "Make": m.make,
        "Model": m.model,
        // A few older nodes are out of warranty so the triage message has something to say.
        "Warranty End": rack === 10 && u <= 6 ? "2025-06-30" : "2028-09-30",
      });
      n++;
    }
  }
  return items;
}

/** The site's starting asset records: the mock export, run through the same importer as a real one. */
export function seedAssets(site: string): Asset[] {
  const { assets, errors } = importDcim(mockDcimExport(site), site);
  if (errors.length) throw new Error(`Mock DCIM export is invalid: ${errors.join(" ")}`);
  return assets;
}

/** On-site spares. PSUs and GPUs are at zero so those failures go down the RMA path. */
export const SEED_SPARES: Record<PartType, number> = {
  psu: 0,
  dimm: 4,
  nvme: 2,
  fan: 3,
  nic: 1,
  optic: 6,
  gpu: 0,
  motherboard: 0,
};

/** Closed repairs from the last few weeks so MTTR has history on first load. */
export const SEED_HISTORY: { hostOffset: number; part: PartType; symptom: string; daysAgo: number; hours: number; path: "spare" | "rma" }[] = [
  { hostOffset: 3, part: "dimm", symptom: "Correctable ECC errors above threshold on DIMM A4", daysAgo: 21, hours: 3, path: "spare" },
  { hostOffset: 14, part: "nvme", symptom: "NVMe drive 2 reporting media errors", daysAgo: 12, hours: 5, path: "spare" },
  { hostOffset: 31, part: "gpu", symptom: "GPU 5 Xid 79, fell off the bus", daysAgo: 6, hours: 52, path: "rma" },
];
