// Mock site data. Fictional site, serials, and IPs: no real company data.
// Device makes and models are real products, used only to make the demo layout realistic.
import { importDcim, type DcimItem } from "./dcim";
import type { Asset, PartType } from "./logic";

/** Bump when the demo layout changes, so existing demo sites are re-seeded with it. */
export const DEMO_LAYOUT_VERSION = "hybrid-v3"; // v3: repair history matches the hybrid pod

type Dev = { cls: string; make: string; model: string; ru: number; role: string };

const PATCH: Dev = { cls: "Passive", make: "Panduit", model: "1U fiber enclosure", ru: 1, role: "FPP" };
const TOR: Dev = { cls: "Network", make: "Arista", model: "7050CX3-32S (32x 100GbE)", ru: 1, role: "TOR" };
const IB_LEAF: Dev = { cls: "Network", make: "NVIDIA", model: "QM9700 (64x NDR 400Gb/s)", ru: 1, role: "IBLEAF" };
const IB_SPINE: Dev = { ...IB_LEAF, role: "IBSPINE" };
const ETH_SPINE: Dev = { ...TOR, role: "SPINE" };
const MGMT_SW: Dev = { cls: "Network", make: "Arista", model: "7010TX-48 (1GbE management)", ru: 1, role: "MGMT" };
const CONSOLE: Dev = { cls: "Management", make: "Lantronix", model: "SLC 8000 console server", ru: 1, role: "CON" };
const KVM: Dev = { cls: "Management", make: "Raritan", model: "Dominion KX III KVM over IP", ru: 1, role: "KVM" };
const DGX: Dev = { cls: "GPU Server", make: "NVIDIA", model: "DGX H100 (8x H100 SXM5)", ru: 8, role: "DGX" };
const SMC_GPU: Dev = { cls: "GPU Server", make: "Supermicro", model: "SYS-821GE-TNHR (8x H100 SXM5)", ru: 8, role: "GPU" };
const R760: Dev = { cls: "Server", make: "Dell", model: "PowerEdge R760", ru: 2, role: "CMP" };
const R760_HEAD: Dev = { ...R760, cls: "Management", role: "HEAD" };
const R7625_NVME: Dev = { cls: "Storage", make: "Dell", model: "PowerEdge R7625 (24x NVMe)", ru: 2, role: "NVME" };

/**
 * The demo pod: four 48 RU cabinets in a hybrid layout.
 *  R10  GPU compute: 4x NVIDIA DGX H100 (8U) under a ToR switch, InfiniBand leaf, and management switch
 *  R11  GPU compute: 4x Supermicro 8-GPU H100 servers (8U), same network stack
 *  R12  CPU compute: 14x Dell PowerEdge R760 (2U)
 *  R13  Storage and management: InfiniBand and Ethernet spines, KVM, console, NVMe storage, head nodes
 * Top-of-rack network sits at the top of each cabinet; open RU is left for growth and cable management.
 */
const LAYOUT: Record<number, [number, Dev][]> = {
  10: [[48, PATCH], [47, TOR], [46, IB_LEAF], [45, MGMT_SW], [34, DGX], [26, DGX], [18, DGX], [10, DGX], [9, CONSOLE]],
  11: [[48, PATCH], [47, TOR], [46, IB_LEAF], [45, MGMT_SW], [34, SMC_GPU], [26, SMC_GPU], [18, SMC_GPU], [10, SMC_GPU], [9, CONSOLE]],
  12: [[48, PATCH], [47, TOR], [46, MGMT_SW], ...[28, 26, 24, 22, 20, 18, 16, 14, 12, 10, 8, 6, 4, 2].map((u) => [u, R760] as [number, Dev])],
  13: [
    [48, PATCH], [47, PATCH], [46, IB_SPINE], [45, IB_SPINE], [44, ETH_SPINE], [43, ETH_SPINE], [42, MGMT_SW], [41, KVM], [40, CONSOLE],
    [36, R7625_NVME], [34, R7625_NVME], [32, R7625_NVME], [30, R7625_NVME], [24, R760_HEAD], [22, R760_HEAD],
  ],
};

/** A mock dcTrack-style export for one site, built from the layout above. */
export function mockDcimExport(site: string): DcimItem[] {
  const S = site.toUpperCase();
  const s = site.toLowerCase();
  const items: DcimItem[] = [];
  let serial = 1;
  for (const rack of Object.keys(LAYOUT).map(Number)) {
    const roleCount: Record<string, number> = {};
    // Number devices of each role from the bottom of the cabinet up, as racks are usually labeled.
    const devices = [...LAYOUT[rack]].sort((a, b) => a[0] - b[0]);
    for (const [u, d] of devices) {
      const n = (roleCount[d.role] = (roleCount[d.role] ?? 0) + 1);
      const name = `${S}-R${rack}-${d.role}${String(n).padStart(2, "0")}`;
      const isServer = d.cls === "GPU Server" || d.cls === "Server" || d.cls === "Storage" || d.role === "HEAD";
      const passive = d.cls === "Passive";
      items.push({
        "Name": name,
        "Class": d.cls,
        "Serial Number": `SN-${S}${String(serial++).padStart(4, "0")}`,
        // Management network: servers by U position, network and management gear at .2xx.
        "IP Address": passive ? null : isServer ? `10.40.${rack}.${u}` : `10.40.${rack}.${200 + u}`,
        // Servers are named by cabinet and U; switches and appliances by role.
        "Hostname": passive ? null : isServer ? `${s}-r${rack}-u${u}` : name.toLowerCase(),
        "Cabinet": `${S}-R${rack}`,
        "U Position": u,
        "RU Height": d.ru,
        "Make": d.make,
        "Model": d.model,
        // The oldest CPU servers are out of warranty so the triage message has something to say.
        "Warranty End": rack === 12 && u <= 6 ? "2026-06-30" : "2029-03-31",
      });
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

/**
 * Closed repairs from the last few weeks, one per device class in the hybrid pod, so the "Recently
 * closed" list and MTTR make sense on first load. Hostnames follow site SEA04's layout above.
 */
export interface SeedRepair {
  host: (s: string) => string;
  part: PartType;
  symptom: string;
  daysAgo: number;
  hours: number; // open to resolved
  path: "spare" | "rma";
  missedPartSla?: boolean; // the vendor missed its part delivery SLA
}

export const SEED_HISTORY: SeedRepair[] = [
  { host: (s) => `${s}-r10-u26`, part: "gpu", symptom: "GPU 4 Xid 79, fell off the bus", daysAgo: 4, hours: 52, path: "rma", missedPartSla: true },
  { host: (s) => `${s}-r10-ibleaf01`, part: "optic", symptom: "Port 7 transceiver low RX power, link flapping", daysAgo: 8, hours: 1.5, path: "spare" },
  { host: (s) => `${s}-r13-u32`, part: "nvme", symptom: "NVMe drive 14 reporting media errors", daysAgo: 11, hours: 3, path: "spare" },
  { host: (s) => `${s}-r12-u8`, part: "dimm", symptom: "Correctable ECC errors above threshold on DIMM A4", daysAgo: 15, hours: 2, path: "spare" },
  { host: (s) => `${s}-r11-u18`, part: "fan", symptom: "Fan 3 failed, GPU 6 thermal throttling", daysAgo: 19, hours: 2.5, path: "spare" },
  { host: (s) => `${s}-r13-u22`, part: "psu", symptom: "Head node PSU 2 failed, running on a single feed", daysAgo: 24, hours: 26, path: "rma" },
];
