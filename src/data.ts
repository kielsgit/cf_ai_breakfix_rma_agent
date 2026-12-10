// Mock site data. Fictional site, serials, and vendors: no real company data.
import type { Asset, PartType } from "./logic";

const MODELS = [
  { model: "PowerEdge R760", vendor: "Dell", height: 2, family: "compute" },
  { model: "SYS-821GE-TNHR (8x H100)", vendor: "Supermicro", height: 4, family: "gpu" },
] as const;

/** 4 racks of servers at one site. Racks 10-12 hold compute nodes, rack 13 holds GPU nodes. */
export function seedAssets(site: string): Asset[] {
  const s = site.toLowerCase();
  const assets: Asset[] = [];
  let n = 1;
  for (const rack of [10, 11, 12, 13]) {
    const m = rack === 13 ? MODELS[1] : MODELS[0];
    const positions = rack === 13 ? [2, 6, 10, 14, 18] : [2, 4, 6, 8, 10, 12, 14, 16, 18, 20];
    for (const u of positions) {
      // A few older nodes are out of warranty so the triage message has something to say.
      const warranty = rack === 10 && u <= 6 ? "2025-06-30" : "2028-09-30";
      assets.push({
        serial: `SN-${site.toUpperCase()}${String(n).padStart(4, "0")}`,
        hostname: `${s}-r${rack}-u${u}`,
        rack,
        u,
        height: m.height,
        model: m.model,
        vendor: m.vendor,
        status: "in_service",
        warranty_end: warranty,
      });
      n++;
    }
  }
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
