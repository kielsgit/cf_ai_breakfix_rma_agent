import { describe, expect, it } from "vitest";
import { mockDcimExport } from "../src/data";
import { RACK_UNITS, importDcim, type DcimItem } from "../src/dcim";
import { findAsset, parseAssetRef } from "../src/logic";

const item = (over: Partial<DcimItem> = {}): DcimItem => ({
  "Name": "CMP-SEA04-900", "Serial Number": "SN-TEST0001", "IP Address": "10.40.12.30", "Hostname": "sea04-r12-u30",
  "Cabinet": "SEA04-R12", "U Position": 30, "RU Height": 2, "Make": "Dell", "Model": "PowerEdge R760", "Warranty End": "2028-09-30",
  ...over,
});

describe("importDcim", () => {
  it("maps the mock dcTrack export: 239 devices in 20 cabinets, all inside 48 RU", () => {
    const { assets, errors } = importDcim(mockDcimExport("SEA04"), "SEA04");
    expect(errors).toEqual([]);
    expect(assets).toHaveLength(239);
    expect(new Set(assets.map((a) => a.rack))).toEqual(new Set(Array.from({ length: 20 }, (_, i) => i + 1)));
    expect(assets.every((a) => a.u >= 1 && a.u + a.height - 1 <= RACK_UNITS)).toBe(true);
    expect(assets.find((a) => a.hostname === "sea04-r12-u18")).toMatchObject({
      name: "SEA04-R12-NODE09", kind: "compute", ip: "10.40.12.18", vendor: "Cloudflare", model: expect.stringContaining("Gen 12"), rack: 12, u: 18, height: 2,
    });
    expect(assets.find((a) => a.hostname === "sea04-r10-u10")).toMatchObject({ kind: "gpu", vendor: "NVIDIA", height: 8 });
    expect(assets.find((a) => a.name === "SEA04-R13-IBSPINE01")).toMatchObject({ kind: "network", u: 45, hostname: "sea04-r13-ibspine01" });
    expect(assets.find((a) => a.name === "SEA04-R10-FPP01")).toMatchObject({ kind: "passive", hostname: "", ip: null, u: 48 });
    expect(assets.find((a) => a.name === "SEA04-R01-CORE01")).toMatchObject({ kind: "network", row: "A", hostname: "sea04-r01-core01" });
    expect(assets.filter((a) => a.rack === 8 && a.kind === "gpu").every((a) => a.vendor === "NVIDIA" && a.height === 8)).toBe(true);
    expect(assets.find((a) => a.hostname === "sea04-r03-u8")).toMatchObject({ warranty_end: "2026-06-30", row: "A" });
  });

  it("accepts numbers sent as strings, as spreadsheets often export them", () => {
    const { assets, errors } = importDcim([item({ "U Position": "30", "RU Height": "2" })], "SEA04");
    expect(errors).toEqual([]);
    expect(assets[0]).toMatchObject({ u: 30, height: 2, rack: 12 });
  });

  it("rejects a device that runs past the top of a 48 RU rack", () => {
    const { assets, errors } = importDcim([item({ "U Position": 47, "RU Height": 4 })], "SEA04");
    expect(assets).toEqual([]);
    expect(errors[0]).toContain("runs past the top of a 48 RU rack");
  });

  it("rejects U positions outside 1 to 48", () => {
    expect(importDcim([item({ "U Position": 0 })], "SEA04").errors[0]).toContain("U Position");
    expect(importDcim([item({ "U Position": 49 })], "SEA04").errors[0]).toContain("U Position");
  });

  it("rejects overlapping devices in the same cabinet, but not in different cabinets", () => {
    const a = item();
    const b = item({ "Name": "CMP-SEA04-901", "Serial Number": "SN-TEST0002", "Hostname": "sea04-r12-u31", "U Position": 31 });
    expect(importDcim([a, b], "SEA04").errors[0]).toContain("overlaps CMP-SEA04-900 at SEA04-R12 U31");
    const c = { ...b, "Cabinet": "SEA04-R11" };
    expect(importDcim([a, c], "SEA04").errors).toEqual([]);
  });

  it("rejects duplicates, missing fields, bad IPs, and bad cabinets, and imports nothing", () => {
    const { assets, errors } = importDcim(
      [item(), item({ "Hostname": "x" }), item({ "Name": "", "Serial Number": "SN-2", "Hostname": "y", "U Position": 1 }), item({ "Name": "N4", "Serial Number": "SN-3", "Hostname": "z", "IP Address": "10.40.1", "U Position": 5 }), item({ "Name": "N5", "Serial Number": "SN-4", "Hostname": "w", "Cabinet": "Room 2", "U Position": 9 })],
      "SEA04",
    );
    expect(assets).toEqual([]);
    expect(errors.join(" ")).toMatch(/duplicate Serial Number/);
    expect(errors.join(" ")).toMatch(/missing Name/);
    expect(errors.join(" ")).toMatch(/not a valid IPv4/);
    expect(errors.join(" ")).toMatch(/should end in R<number>/);
  });

  it("lets passive items skip Hostname but requires it for everything else, and checks Class", () => {
    expect(importDcim([item({ "Class": "Passive", "Hostname": null, "IP Address": null })], "SEA04").errors).toEqual([]);
    expect(importDcim([item({ "Hostname": null })], "SEA04").errors[0]).toContain("missing Hostname");
    expect(importDcim([item({ "Class": "Toaster" })], "SEA04").errors[0]).toContain('Class "Toaster"');
  });

  it("rejects an empty or non-list export", () => {
    expect(importDcim([], "SEA04").errors).toHaveLength(1);
    expect(importDcim({ items: [] }, "SEA04").errors).toHaveLength(1);
  });
});

describe("finding a device by its DCIM Name or IP", () => {
  const { assets } = importDcim(mockDcimExport("SEA04"), "SEA04");
  it("matches the Name field and the management IP from chat text", () => {
    expect(findAsset(assets, parseAssetRef("SEA04-R12-NODE09 has an amber PSU light"))?.hostname).toBe("sea04-r12-u18");
    expect(findAsset(assets, parseAssetRef("10.40.10.10 stopped responding"))?.hostname).toBe("sea04-r10-u10");
    expect(findAsset(assets, parseAssetRef("SEA04-R13-IBSPINE01 port 12 has low light levels"))?.kind).toBe("network");
    expect(findAsset(assets, parseAssetRef("sea04-r10-ibleaf01 is flapping"))?.name).toBe("SEA04-R10-IBLEAF01");
  });
});

describe("seed repair history", () => {
  it("points every closed repair at a real device in the current layout, across device classes", async () => {
    const { SEED_HISTORY } = await import("../src/data");
    const { assets } = importDcim(mockDcimExport("SEA04"), "SEA04");
    const devices = SEED_HISTORY.map((h) => assets.find((a) => a.hostname === h.host("sea04")));
    expect(devices.every(Boolean)).toBe(true);
    expect(new Set(devices.map((d) => d!.kind))).toEqual(new Set(["gpu", "network", "storage", "compute", "management"]));
  });
});

describe("import limits", () => {
  it("rejects oversized exports and overlong fields", async () => {
    const { MAX_ITEMS } = await import("../src/dcim");
    const many = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => item({ "Name": `N${i}`, "Serial Number": `SN-${i}`, "Hostname": `h${i}` }));
    expect(importDcim(many, "SEA04").errors[0]).toContain(`limit is ${MAX_ITEMS}`);
    expect(importDcim([item({ "Model": "x".repeat(200) })], "SEA04").errors[0]).toContain("longer than 120 characters");
  });

  it("refuses a device whose cabinet belongs to another site", () => {
    const r = importDcim([item({ "Cabinet": "SJC01-R12" })], "SEA04");
    expect(r.errors[0]).toContain("belongs to SJC01");
    expect(importDcim([item({ "Cabinet": "sea04-R12" })], "SEA04").errors).toEqual([]); // case doesn't matter
  });
});
