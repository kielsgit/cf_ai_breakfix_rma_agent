import { describe, expect, it } from "vitest";
import { mockDcimExport, seedAssets, seedHistoryFor, seedSparesFor } from "../src/data";
import { importDcim } from "../src/dcim";
import { SITES, rackUnitsFor } from "../src/sites";

const racksOf = (site: string) => {
  const m = new Map<number, ReturnType<typeof seedAssets>>();
  for (const a of seedAssets(site)) m.set(a.rack, [...(m.get(a.rack) ?? []), a]);
  return m;
};

describe("sites", () => {
  it("lists three sites with SEA04 first and 42 RU cabinets at the new ones", () => {
    expect(SITES.map((s) => s.code)).toEqual(["SEA04", "SJC01", "SFO02"]);
    expect([rackUnitsFor("SEA04"), rackUnitsFor("SJC01"), rackUnitsFor("sfo02"), rackUnitsFor("XYZ99")]).toEqual([48, 42, 42, 48]);
  });

  it("builds the requested number of cabinets", () => {
    expect(racksOf("SEA04").size).toBe(20);
    expect(racksOf("SJC01").size).toBe(10);
    expect(racksOf("SFO02").size).toBe(16);
  });

  for (const site of ["SJC01", "SFO02"]) {
    it(`${site}: imports cleanly into 42 RU cabinets with unique names, serials, hostnames, and IPs`, () => {
      const { assets, errors } = importDcim(mockDcimExport(site), site, rackUnitsFor(site));
      expect(errors).toEqual([]);
      expect(assets.every((a) => a.u + a.height - 1 <= 42)).toBe(true);
      const ips = assets.map((a) => a.ip).filter(Boolean);
      expect(new Set(ips).size).toBe(ips.length);
      expect(assets.every((a) => a.name.startsWith(site))).toBe(true);
    });

    it(`${site}: is refused if a device would run past a 42 RU cabinet`, () => {
      const items = mockDcimExport(site).map((i) => ({ ...i }));
      items[0]["U Position"] = 43;
      expect(importDcim(items, site, 42).errors.length).toBeGreaterThan(0);
    });

    it(`${site}: every seeded repair points at a real device, and the spares cover every part`, () => {
      const assets = seedAssets(site);
      for (const h of seedHistoryFor(site)) {
        expect(assets.find((a) => a.hostname === h.host(site.toLowerCase())), h.host(site.toLowerCase())).toBeTruthy();
      }
      expect(Object.keys(seedSparesFor(site)).sort()).toEqual(Object.keys(seedSparesFor("SEA04")).sort());
    });
  }

  it("compute cabinets follow the rack elevation example", () => {
    const rack = racksOf("SJC01").get(5)!;
    const at = (u: number) => rack.find((a) => a.u === u);
    expect(at(42)?.kind).toBe("network");
    expect(at(41)?.kind).toBe("network"); // two ToR switches
    expect(at(40)?.model).toMatch(/management/i); // out-of-band switch
    expect(at(39)?.kind).toBe("passive");
    expect(at(38)?.kind).toBe("passive"); // fiber patch panels
    const nodes = rack.filter((a) => a.kind === "compute");
    expect(nodes).toHaveLength(16);
    expect(nodes.every((a) => a.height === 2)).toBe(true);
    expect(Math.min(...nodes.map((a) => a.u))).toBe(4);
    expect(Math.max(...nodes.map((a) => a.u + a.height - 1))).toBe(37);
    for (const u of [20, 21, 1, 2, 3]) expect(at(u)).toBeUndefined(); // blanking panels and power whips
    expect(nodes.some((a) => a.u < 20 && a.u + 1 >= 20)).toBe(false);
  });

  it("SFO02 has six GPU cluster cabinets of four 8-GPU servers, with spines in the core", () => {
    const racks = racksOf("SFO02");
    const gpuRacks = [...racks.values()].filter((r) => r.some((a) => a.kind === "gpu"));
    expect(gpuRacks).toHaveLength(6);
    for (const r of gpuRacks) expect(r.filter((a) => a.kind === "gpu")).toHaveLength(4);
    expect(racks.get(1)!.filter((a) => /QM9700/.test(a.model) && /IBSPINE/.test(a.name))).toHaveLength(2);
    expect(racks.get(10)!.filter((a) => a.kind === "compute")).toHaveLength(8);
  });

  it("SJC01 has no GPU servers, and Gen 12 and Gen 13 nodes are both present", () => {
    const assets = seedAssets("SJC01");
    expect(assets.some((a) => a.kind === "gpu")).toBe(false);
    expect(assets.some((a) => /Gen 12/.test(a.model))).toBe(true);
    expect(assets.some((a) => /Gen 13/.test(a.model))).toBe(true);
    expect(racksOf("SJC01").get(10)!.filter((a) => a.kind === "compute")).toHaveLength(6);
  });

  it("management addresses never repeat across sites", () => {
    const ips = ["SEA04", "SJC01", "SFO02"].flatMap((s) => seedAssets(s).map((a) => a.ip).filter(Boolean));
    expect(new Set(ips).size).toBe(ips.length);
  });
});

describe("CPU nodes in the GPU cabinets", () => {
  it.each([["SEA04", 8, 4], ["SFO02", 6, 2]])("%s: each of its %i GPU cabinets also holds %i Gen 13 CPU nodes, clear of the GPU servers", (site, cabinets, perRack) => {
    const racks = racksOf(site);
    const gpuRacks = [...racks.values()].filter((r) => r.some((a) => a.kind === "gpu"));
    expect(gpuRacks).toHaveLength(cabinets);
    for (const r of gpuRacks) {
      const cpu = r.filter((a) => a.kind === "compute");
      expect(cpu).toHaveLength(perRack);
      expect(cpu.every((a) => a.vendor === "Cloudflare" && /Gen 13/.test(a.model) && a.height === 2)).toBe(true);
      const gpuBottom = Math.min(...r.filter((a) => a.kind === "gpu").map((a) => a.u));
      expect(cpu.every((a) => a.u + a.height - 1 < gpuBottom)).toBe(true); // under the GPU servers
    }
  });
  it("SJC01 is unchanged", () => {
    expect(seedAssets("SJC01")).toHaveLength(192);
  });
});

describe("SEA04 compute", () => {
  it("runs Gen 12 and Gen 13 nodes instead of Dell servers; storage and GPU servers keep their models", () => {
    const assets = seedAssets("SEA04");
    const compute = assets.filter((a) => a.kind === "compute");
    expect(compute).toHaveLength(14 * 5 + 10 * 2 + 8 * 4); // CPU cabinets, plus 4 per GPU cabinet
    expect(compute.every((a) => a.vendor === "Cloudflare" && /^Gen 1[23] /.test(a.model))).toBe(true);
    expect(new Set(compute.filter((a) => a.rack <= 12 && ![7, 8, 9, 10, 11].includes(a.rack)).map((a) => /Gen (\d+)/.exec(a.model)![1]))).toEqual(new Set(["12"]));
    expect(new Set(compute.filter((a) => a.rack >= 17).map((a) => /Gen (\d+)/.exec(a.model)![1]))).toEqual(new Set(["13"]));
    expect(assets.filter((a) => a.kind === "management" && /HEAD/.test(a.name)).every((a) => /Gen 13/.test(a.model))).toBe(true);
    expect(assets.some((a) => /R760/.test(a.model))).toBe(false);
    expect(assets.filter((a) => a.kind === "storage").every((a) => a.vendor === "Dell")).toBe(true);
    expect(assets.filter((a) => a.kind === "gpu").map((a) => a.vendor).sort().filter((v, i, x) => x.indexOf(v) === i)).toEqual(["NVIDIA", "Supermicro"]);
  });
});
