// Mock site data. Fictional site, serials, and IPs: no real company data.
// Device makes and models are real products, used only to make the demo layout realistic.
import { importDcim, type DcimItem } from "./dcim";
import type { Asset, PartType } from "./logic";

/** Bump when the demo layout changes, so existing demo sites are re-seeded with it. */
export const DEMO_LAYOUT_VERSION = "site-v4-20-h2"; // v4: 20 cabinets in two rows; h2: repair history reaches into the last 7 days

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
const CORE: Dev = { ...TOR, role: "CORE" };

type Rack = { row: "A" | "B"; devices: [number, Dev][]; warranty?: string };

const at = (us: number[], d: Dev): [number, Dev][] => us.map((u) => [u, d]);
const evens = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i * 2);

/** GPU cabinet: patch panel, ToR, InfiniBand leaf, and management switch up top; four 8U GPU servers; console below. */
const gpuRack = (gpu: Dev): [number, Dev][] => [[48, PATCH], [47, TOR], [46, IB_LEAF], [45, MGMT_SW], ...at([34, 26, 18, 10], gpu), [9, CONSOLE]];
/** CPU cabinet: patch panel, ToR, and management switch up top; 2U servers filled from the bottom. */
const cpuRack = (servers: number): [number, Dev][] => [[48, PATCH], [47, TOR], [46, MGMT_SW], ...at(evens(2, servers), R760)];
/** Storage cabinet: network up top; 2U NVMe servers in the middle of the rack. */
const storageRack = (nodes: number): [number, Dev][] => [[48, PATCH], [47, TOR], [46, MGMT_SW], ...at(evens(22, nodes), R7625_NVME)];

/**
 * The demo site: 20 cabinets of 48 RU in two rows, laid out the way a production hall grows.
 *
 * Row A  R01       Network core (MDA): fiber patch panels, core switches, management switch, KVM, console
 *        R02-R05   CPU compute: 14x Dell R760 each (R02-R03 are the oldest batch, out of warranty)
 *        R06       Storage: 8x Dell R7625 NVMe
 *        R07-R10   GPU pod 1: 4x NVIDIA DGX H100 each (16 DGX, 128 GPUs)
 * Row B  R11       GPU pod 2: 4x Supermicro 8-GPU H100
 *        R12       CPU compute
 *        R13       Storage and management: InfiniBand and Ethernet spines, KVM, console, NVMe storage, head nodes
 *        R14-R16   GPU pod 2 continued: 4x Supermicro 8-GPU H100 each (16 servers, 128 GPUs)
 *        R17-R18   CPU compute, newest racks, still being filled (10 servers each)
 *        R19       Storage: 8x Dell R7625 NVMe
 *        R20       Expansion: network and console in place, two head nodes, the rest reserved
 *
 * Top-of-rack network sits at the top of each cabinet; open RU is left for growth and cable management.
 */
const SITE: Record<number, Rack> = {
  1: { row: "A", devices: [...at([48, 47, 46, 45, 39, 38, 37, 36], PATCH), [44, CORE], [43, CORE], [42, MGMT_SW], [41, KVM], [40, CONSOLE]] },
  2: { row: "A", devices: cpuRack(14), warranty: "2026-06-30" },
  3: { row: "A", devices: cpuRack(14), warranty: "2026-06-30" },
  4: { row: "A", devices: cpuRack(14) },
  5: { row: "A", devices: cpuRack(14) },
  6: { row: "A", devices: storageRack(8) },
  7: { row: "A", devices: gpuRack(DGX) },
  8: { row: "A", devices: gpuRack(DGX) },
  9: { row: "A", devices: gpuRack(DGX) },
  10: { row: "A", devices: gpuRack(DGX) },
  11: { row: "B", devices: gpuRack(SMC_GPU) },
  12: { row: "B", devices: cpuRack(14) },
  13: {
    row: "B",
    devices: [
      [48, PATCH], [47, PATCH], [46, IB_SPINE], [45, IB_SPINE], [44, ETH_SPINE], [43, ETH_SPINE], [42, MGMT_SW], [41, KVM], [40, CONSOLE],
      ...at([36, 34, 32, 30], R7625_NVME), ...at([24, 22], R760_HEAD),
    ],
  },
  14: { row: "B", devices: gpuRack(SMC_GPU) },
  15: { row: "B", devices: gpuRack(SMC_GPU) },
  16: { row: "B", devices: gpuRack(SMC_GPU) },
  17: { row: "B", devices: cpuRack(10) },
  18: { row: "B", devices: cpuRack(10) },
  19: { row: "B", devices: storageRack(8) },
  20: { row: "B", devices: [[48, PATCH], [47, TOR], [46, MGMT_SW], [40, CONSOLE], ...at([24, 22], R760_HEAD)] },
};

/** A mock dcTrack-style export for one site, built from the layout above. */
export function mockDcimExport(site: string): DcimItem[] {
  const S = site.toUpperCase();
  const s = site.toLowerCase();
  const items: DcimItem[] = [];
  for (const rack of Object.keys(SITE).map(Number).sort((a, b) => a - b)) {
    const { row, devices, warranty } = SITE[rack];
    const R = String(rack).padStart(2, "0");
    const roleCount: Record<string, number> = {};
    // Number devices of each role from the bottom of the cabinet up, as racks are usually labeled.
    for (const [u, d] of [...devices].sort((a, b) => a[0] - b[0])) {
      const n = (roleCount[d.role] = (roleCount[d.role] ?? 0) + 1);
      const name = `${S}-R${R}-${d.role}${String(n).padStart(2, "0")}`;
      const isServer = d.cls === "GPU Server" || d.cls === "Server" || d.cls === "Storage" || d.role === "HEAD";
      const passive = d.cls === "Passive";
      items.push({
        "Name": name,
        "Class": d.cls,
        "Row": row,
        // Fictional serials, stable per cabinet and U position.
        "Serial Number": `SN-${S}${R}${String(u).padStart(2, "0")}`,
        // Management network: servers by U position, network and management gear at .2xx.
        "IP Address": passive ? null : isServer ? `10.40.${rack}.${u}` : `10.40.${rack}.${200 + u}`,
        // Servers are named by cabinet and U; switches and appliances by role.
        "Hostname": passive ? null : isServer ? `${s}-r${R}-u${u}` : name.toLowerCase(),
        "Cabinet": `${S}-R${R}`,
        "U Position": u,
        "RU Height": d.ru,
        "Make": d.make,
        "Model": d.model,
        // Older batches are out of warranty so the triage message has something to say.
        "Warranty End": warranty ?? (rack === 12 && u <= 6 ? "2026-06-30" : "2029-03-31"),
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

/**
 * On-site spares, sized for a 20-cabinet site. PSUs are on backorder and GPUs and motherboards are never
 * stocked on site, so those failures go down the RMA path.
 */
export const SEED_SPARES: Record<PartType, number> = {
  psu: 0,
  dimm: 12,
  nvme: 8,
  fan: 8,
  nic: 4,
  optic: 24,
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
  partHours?: number; // RMA path: open to part on site
}

export const SEED_HISTORY: SeedRepair[] = [
  { host: (s) => `${s}-r04-u6`, part: "psu", symptom: "PSU 1 failed, amber light, running on a single feed", daysAgo: 0.7, hours: 9, path: "rma", partHours: 5 },
  { host: (s) => `${s}-r06-u24`, part: "nvme", symptom: "NVMe drive 3 predictive failure", daysAgo: 1.5, hours: 2.5, path: "spare" },
  { host: (s) => `${s}-r14-u18`, part: "gpu", symptom: "GPU 5 uncorrectable ECC errors, node drained", daysAgo: 3.5, hours: 71, path: "rma", missedPartSla: true, partHours: 54 },
  { host: (s) => `${s}-r08-u26`, part: "gpu", symptom: "GPU 4 Xid 79, fell off the bus", daysAgo: 4, hours: 52, path: "rma", missedPartSla: true, partHours: 38 },
  { host: (s) => `${s}-r17-u4`, part: "dimm", symptom: "Correctable ECC errors above threshold on DIMM B1", daysAgo: 5.5, hours: 2, path: "spare" },
  { host: (s) => `${s}-r10-ibleaf01`, part: "optic", symptom: "Port 7 transceiver low RX power, link flapping", daysAgo: 8, hours: 1.5, path: "spare" },
  { host: (s) => `${s}-r13-u32`, part: "nvme", symptom: "NVMe drive 14 reporting media errors", daysAgo: 11, hours: 3, path: "spare" },
  { host: (s) => `${s}-r03-u8`, part: "dimm", symptom: "Correctable ECC errors above threshold on DIMM A4", daysAgo: 15, hours: 2, path: "spare" },
  { host: (s) => `${s}-r15-u18`, part: "fan", symptom: "Fan 3 failed, GPU 6 thermal throttling", daysAgo: 19, hours: 2.5, path: "spare" },
  { host: (s) => `${s}-r13-u22`, part: "psu", symptom: "Head node PSU 2 failed, running on a single feed", daysAgo: 24, hours: 26, path: "rma", partHours: 20 },
];
