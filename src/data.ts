// Mock site data. Fictional site, serials, and IPs: no real company data.
// Device makes and models are real products, used only to make the demo layout realistic.
import { importDcim, type DcimItem } from "./dcim";
import type { Asset, PartType } from "./logic";

/** Bump when the demo layout changes, so existing demo sites are re-seeded with it. */
export const DEMO_LAYOUT_VERSION = "site-v5-gpucpu"; // v5: Gen 13 CPU nodes in the GPU cabinets (v4: 20 cabinets in two rows; repair history reaches into the last 7 days)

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
const R7625_NVME: Dev = { cls: "Storage", make: "Dell", model: "PowerEdge R7625 (24x NVMe)", ru: 2, role: "NVME" };
const CORE: Dev = { ...TOR, role: "CORE" };
// Cloudflare's own 2U1N compute nodes. Specs are from Cloudflare's Gen 12 and Gen 13 blog posts; the chassis
// maker is not named there, so "Cloudflare" stands in as the vendor for RMAs. Change it here if yours differs.
const GEN13: Dev = { cls: "Server", make: "Cloudflare", model: "Gen 13 2U1N (EPYC 9965 192-core, 768 GB DDR5, 3x 7.68 TB E1.S, 2x 100GbE)", ru: 2, role: "NODE" };
const GEN12: Dev = { cls: "Server", make: "Cloudflare", model: "Gen 12 2U1N (single socket, 2U chassis)", ru: 2, role: "NODE" };
const HEAD: Dev = { ...GEN13, cls: "Management", role: "HEAD" };

type Rack = { row: "A" | "B"; devices: [number, Dev][]; warranty?: string };

const at = (us: number[], d: Dev): [number, Dev][] => us.map((u) => [u, d]);
const evens = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i * 2);

/**
 * GPU cabinet: patch panel, ToR, InfiniBand leaf, and management switch up top; four 8U GPU servers; console below;
 * and four 2U Gen 13 CPU nodes (the cluster's data prep, login, and services) in the 8 RU under the console.
 */
const gpuRack = (gpu: Dev): [number, Dev][] => [[48, PATCH], [47, TOR], [46, IB_LEAF], [45, MGMT_SW], ...at([34, 26, 18, 10], gpu), [9, CONSOLE], ...at([1, 3, 5, 7], GEN13)];
/** CPU cabinet: patch panel, ToR, and management switch up top; 2U Cloudflare Gen 12 or Gen 13 nodes filled from the bottom. */
const cpuRack = (servers: number, node: Dev): [number, Dev][] => [[48, PATCH], [47, TOR], [46, MGMT_SW], ...at(evens(2, servers), node)];
/** Storage cabinet: network up top; 2U NVMe servers in the middle of the rack. */
const storageRack = (nodes: number): [number, Dev][] => [[48, PATCH], [47, TOR], [46, MGMT_SW], ...at(evens(22, nodes), R7625_NVME)];

/**
 * 42 RU compute cabinet, following the rack elevation example: two ToR switches (U41-42), an out-of-band
 * switch (U40), fiber patch panels (U38-39), 8 nodes in U22-37, U20-21 left open for airflow and the
 * colocation power budget, 8 nodes in U4-19, and U1-3 for power whips (the PDUs are zero-U, vertical).
 * A cabinet that is still being filled gets its nodes from the bottom up.
 */
const computeRack42 = (node: Dev, nodes = 16): [number, Dev][] => [
  [42, TOR], [41, TOR], [40, MGMT_SW], [39, PATCH], [38, PATCH],
  ...at([...evens(4, 8), ...evens(22, 8)].slice(0, nodes), node),
];
/** 42 RU GPU cluster cabinet: as above, with two Gen 13 CPU nodes in the 4 RU under the console. */
const gpuRack42 = (gpu: Dev): [number, Dev][] => [[42, PATCH], [41, TOR], [40, IB_LEAF], [39, MGMT_SW], ...at([30, 22, 14, 6], gpu), [5, CONSOLE], ...at([1, 3], GEN13)];

/**
 * SEA04: 20 cabinets of 48 RU in two rows, laid out the way a production hall grows.
 *
 * Row A  R01       Network core (MDA): fiber patch panels, core switches, management switch, KVM, console
 *        R02-R05   CPU compute: 14x Gen 12 nodes each (R02-R03 are the oldest batch, out of warranty)
 *        R06       Storage: 8x Dell R7625 NVMe
 *        R07-R10   GPU pod 1: 4x NVIDIA DGX H100 each (16 DGX, 128 GPUs), plus 4 Gen 13 CPU nodes each
 * Row B  R11       GPU pod 2: 4x Supermicro 8-GPU H100, plus 4 Gen 13 CPU nodes
 *        R12       CPU compute, 14x Gen 12 nodes
 *        R13       Storage and management: InfiniBand and Ethernet spines, KVM, console, NVMe storage, Gen 13 head nodes
 *        R14-R16   GPU pod 2 continued: 4x Supermicro 8-GPU H100 each (16 servers, 128 GPUs), 4 Gen 13 CPU nodes each
 *        R17-R18   CPU compute, newest racks, still being filled (10 Gen 13 nodes each)
 *        R19       Storage: 8x Dell R7625 NVMe
 *        R20       Expansion: network and console in place, two head nodes, the rest reserved
 *
 * Top-of-rack network sits at the top of each cabinet; open RU is left for growth and cable management.
 */
const SEA04_LAYOUT: Record<number, Rack> = {  1: { row: "A", devices: [...at([48, 47, 46, 45, 39, 38, 37, 36], PATCH), [44, CORE], [43, CORE], [42, MGMT_SW], [41, KVM], [40, CONSOLE]] },
  2: { row: "A", devices: cpuRack(14, GEN12), warranty: "2026-06-30" },
  3: { row: "A", devices: cpuRack(14, GEN12), warranty: "2026-06-30" },
  4: { row: "A", devices: cpuRack(14, GEN12) },
  5: { row: "A", devices: cpuRack(14, GEN12) },
  6: { row: "A", devices: storageRack(8) },
  7: { row: "A", devices: gpuRack(DGX) },
  8: { row: "A", devices: gpuRack(DGX) },
  9: { row: "A", devices: gpuRack(DGX) },
  10: { row: "A", devices: gpuRack(DGX) },
  11: { row: "B", devices: gpuRack(SMC_GPU) },
  12: { row: "B", devices: cpuRack(14, GEN12) },
  13: {
    row: "B",
    devices: [
      [48, PATCH], [47, PATCH], [46, IB_SPINE], [45, IB_SPINE], [44, ETH_SPINE], [43, ETH_SPINE], [42, MGMT_SW], [41, KVM], [40, CONSOLE],
      ...at([36, 34, 32, 30], R7625_NVME), ...at([24, 22], HEAD),
    ],
  },
  14: { row: "B", devices: gpuRack(SMC_GPU) },
  15: { row: "B", devices: gpuRack(SMC_GPU) },
  16: { row: "B", devices: gpuRack(SMC_GPU) },
  17: { row: "B", devices: cpuRack(10, GEN13) },
  18: { row: "B", devices: cpuRack(10, GEN13) },
  19: { row: "B", devices: storageRack(8) },
  20: { row: "B", devices: [[48, PATCH], [47, TOR], [46, MGMT_SW], [40, CONSOLE], ...at([24, 22], HEAD)] },
};

/**
 * SJC01: 10 cabinets of 42 RU in two rows. Homogeneous, stateless Gen 12 and Gen 13 compute behind one network core.
 *
 * Row A  R01       Network core: fiber patch panels (transit, peering, cross-connects), core switches, management, KVM, console
 *        R02-R04   Gen 12 nodes, 16 per cabinet (R02 is the oldest batch, out of warranty)
 *        R05       Gen 13 nodes, 16
 * Row B  R06-R09   Gen 13 nodes, 16 per cabinet
 *        R10       Gen 13 nodes, newest cabinet, still being filled (6 of 16)
 */
const SJC01_LAYOUT: Record<number, Rack> = {
  1: { row: "A", devices: [...at([42, 41, 40, 39, 33, 32, 31, 30], PATCH), [38, CORE], [37, CORE], [36, MGMT_SW], [35, KVM], [34, CONSOLE]] },
  2: { row: "A", devices: computeRack42(GEN12), warranty: "2026-06-30" },
  3: { row: "A", devices: computeRack42(GEN12) },
  4: { row: "A", devices: computeRack42(GEN12) },
  5: { row: "A", devices: computeRack42(GEN13) },
  6: { row: "B", devices: computeRack42(GEN13) },
  7: { row: "B", devices: computeRack42(GEN13) },
  8: { row: "B", devices: computeRack42(GEN13) },
  9: { row: "B", devices: computeRack42(GEN13) },
  10: { row: "B", devices: computeRack42(GEN13, 6) },
};

/**
 * SFO02: 16 cabinets of 42 RU in two rows: a network core that also carries the GPU cluster's spines, nine
 * compute cabinets, and six GPU cluster cabinets.
 *
 * Row A  R01       Network core: patch panels, core switches, InfiniBand and Ethernet spines, management, KVM, console
 *        R02-R03   Gen 12 nodes, 16 per cabinet (R02 is the oldest batch, out of warranty)
 *        R04-R08   Gen 13 nodes, 16 per cabinet
 * Row B  R09       Gen 13 nodes, 16
 *        R10       Gen 13 nodes, newest cabinet, still being filled (8 of 16)
 *        R11-R13   GPU cluster 1: 4x NVIDIA DGX H100 each (12 DGX, 96 GPUs), plus 2 Gen 13 CPU nodes each
 *        R14-R16   GPU cluster 2: 4x Supermicro 8-GPU H100 each (12 servers, 96 GPUs), plus 2 Gen 13 CPU nodes each
 */
const SFO02_LAYOUT: Record<number, Rack> = {
  1: {
    row: "A",
    devices: [
      ...at([42, 41, 40, 39, 33, 32, 31, 30], PATCH), [38, CORE], [37, CORE], [36, MGMT_SW], [35, KVM], [34, CONSOLE],
      [29, IB_SPINE], [28, IB_SPINE], [27, ETH_SPINE], [26, ETH_SPINE],
    ],
  },
  2: { row: "A", devices: computeRack42(GEN12), warranty: "2026-06-30" },
  3: { row: "A", devices: computeRack42(GEN12) },
  4: { row: "A", devices: computeRack42(GEN13) },
  5: { row: "A", devices: computeRack42(GEN13) },
  6: { row: "A", devices: computeRack42(GEN13) },
  7: { row: "A", devices: computeRack42(GEN13) },
  8: { row: "A", devices: computeRack42(GEN13) },
  9: { row: "B", devices: computeRack42(GEN13) },
  10: { row: "B", devices: computeRack42(GEN13, 8) },
  11: { row: "B", devices: gpuRack42(DGX) },
  12: { row: "B", devices: gpuRack42(DGX) },
  13: { row: "B", devices: gpuRack42(DGX) },
  14: { row: "B", devices: gpuRack42(SMC_GPU) },
  15: { row: "B", devices: gpuRack42(SMC_GPU) },
  16: { row: "B", devices: gpuRack42(SMC_GPU) },
};

const LAYOUTS: Record<string, Record<number, Rack>> = { SEA04: SEA04_LAYOUT, SJC01: SJC01_LAYOUT, SFO02: SFO02_LAYOUT };
/** Management network, second octet per site, so addresses never repeat across sites. */
const SITE_NET: Record<string, number> = { SEA04: 40, SJC01: 41, SFO02: 42 };

/** A mock dcTrack-style export for one site, built from its layout. Site codes that are not listed get the SEA04 layout. */
export function mockDcimExport(site: string): DcimItem[] {
  const S = site.toUpperCase();
  const s = site.toLowerCase();
  const items: DcimItem[] = [];
  const SITE = LAYOUTS[S] ?? SEA04_LAYOUT;
  const net = SITE_NET[S] ?? 40;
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
        "IP Address": passive ? null : isServer ? `10.${net}.${rack}.${u}` : `10.${net}.${rack}.${200 + u}`,
        // Servers are named by cabinet and U; switches and appliances by role.
        "Hostname": passive ? null : isServer ? `${s}-r${R}-u${u}` : name.toLowerCase(),
        "Cabinet": `${S}-R${R}`,
        "U Position": u,
        "RU Height": d.ru,
        "Make": d.make,
        "Model": d.model,
        // Older batches are out of warranty so the triage message has something to say.
        "Warranty End": warranty ?? (S === "SEA04" && rack === 12 && u <= 6 ? "2026-06-30" : "2029-03-31"),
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
 * On-site spares, sized for the 20-cabinet SEA04 site (see seedSparesFor for the others). PSUs are on backorder and GPUs and motherboards are never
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

const SJC01_HISTORY: SeedRepair[] = [
  { host: (s) => `${s}-r06-u22`, part: "psu", symptom: "PSU 2 failed, node running on a single feed", daysAgo: 0.8, hours: 10, path: "rma", partHours: 6 },
  { host: (s) => `${s}-r03-u10`, part: "dimm", symptom: "Correctable ECC errors above threshold on DIMM C3", daysAgo: 2, hours: 2, path: "spare" },
  { host: (s) => `${s}-r08-u30`, part: "nic", symptom: "OCP NIC port 2 link down, optics and cable swapped without effect", daysAgo: 3.2, hours: 3.5, path: "spare" },
  { host: (s) => `${s}-r04-u14`, part: "psu", symptom: "PSU 1 failed, amber light", daysAgo: 5.8, hours: 60, path: "rma", missedPartSla: true, partHours: 44 },
  { host: (s) => `${s}-r05-u36`, part: "fan", symptom: "Fan 4 failed, node reporting thermal warning", daysAgo: 6.5, hours: 2.5, path: "spare" },
  { host: (s) => `${s}-r02-u8`, part: "nvme", symptom: "E1.S drive 2 predictive failure", daysAgo: 9, hours: 2.5, path: "spare" },
  { host: (s) => `${s}-r09-u24`, part: "motherboard", symptom: "Node will not POST, BMC reports a CPU voltage fault", daysAgo: 13, hours: 80, path: "rma", missedPartSla: true, partHours: 60 },
  { host: (s) => `${s}-r01-core01`, part: "optic", symptom: "Uplink transceiver low RX power, link flapping", daysAgo: 16, hours: 1.5, path: "spare" },
];

const SFO02_HISTORY: SeedRepair[] = [
  { host: (s) => `${s}-r12-u22`, part: "gpu", symptom: "GPU 2 uncorrectable ECC errors, node drained", daysAgo: 2.5, hours: 66, path: "rma", missedPartSla: true, partHours: 50 },
  { host: (s) => `${s}-r05-u12`, part: "psu", symptom: "PSU 2 failed, node running on a single feed", daysAgo: 1.1, hours: 8, path: "rma", partHours: 4 },
  { host: (s) => `${s}-r07-u26`, part: "dimm", symptom: "Correctable ECC errors above threshold on DIMM A2", daysAgo: 3, hours: 2, path: "spare" },
  { host: (s) => `${s}-r15-u30`, part: "fan", symptom: "Fan 3 failed, GPU 5 thermal throttling", daysAgo: 4.5, hours: 2.5, path: "spare" },
  { host: (s) => `${s}-r14-u14`, part: "gpu", symptom: "GPU 7 Xid 79, fell off the bus", daysAgo: 6, hours: 28, path: "rma", partHours: 21 },
  { host: (s) => `${s}-r13-ibleaf01`, part: "optic", symptom: "Port 11 transceiver low RX power, link flapping", daysAgo: 8, hours: 1.5, path: "spare" },
  { host: (s) => `${s}-r03-u18`, part: "nvme", symptom: "E1.S drive 1 media errors", daysAgo: 12, hours: 3, path: "spare" },
  { host: (s) => `${s}-r01-ibspine01`, part: "optic", symptom: "Port 20 transceiver CRC errors, link flapping", daysAgo: 17, hours: 2, path: "spare" },
  { host: (s) => `${s}-r09-u32`, part: "motherboard", symptom: "Node will not POST, BMC reports a DIMM channel fault", daysAgo: 21, hours: 75, path: "rma", missedPartSla: true, partHours: 58 },
];

/** The closed-repair history a site starts with. Codes that are not listed get SEA04's. */
export function seedHistoryFor(site: string): SeedRepair[] {
  const S = site.toUpperCase();
  return S === "SJC01" ? SJC01_HISTORY : S === "SFO02" ? SFO02_HISTORY : SEED_HISTORY;
}

/** On-site spares per site. The GPU site stocks more optics and NICs; PSUs, GPUs, and motherboards go down the RMA path everywhere. */
export function seedSparesFor(site: string): Record<PartType, number> {
  const S = site.toUpperCase();
  if (S === "SJC01") return { ...SEED_SPARES, dimm: 8, nvme: 6, fan: 6, optic: 16 };
  if (S === "SFO02") return { ...SEED_SPARES, nic: 6, optic: 32 };
  return SEED_SPARES;
}
