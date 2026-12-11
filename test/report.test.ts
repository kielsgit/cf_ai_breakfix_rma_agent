import { describe, expect, it } from "vitest";
import { seedAssets } from "../src/data";
import { writeReportSummary } from "../src/llm";
import type { Asset, Repair } from "../src/logic";
import {
  adhocRange,
  buildReport,
  exportFileName,
  isExportSection,
  reportTable,
  toDelimited,
  computePeriod,
  numbersIn,
  reportFacts,
  reportMarkdown,
  templateSummary,
  ungroundedNumbers,
  weeklyRange,
} from "../src/report";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const H = 3_600_000;
const D = 24 * H;

function asset(serial: string, vendor: string, over: Partial<Asset> = {}): Asset {
  return {
    serial, hostname: serial.toLowerCase(), kind: "compute", name: serial, ip: null, rack: 1, row: "A", u: 1, height: 1,
    model: "M", vendor, status: "in_service", warranty_end: "2030-01-01", ...over,
  };
}

function repair(over: Partial<Repair>): Repair {
  return {
    id: "R-0001", workflow_id: "wf", serial: "S1", hostname: "s1", symptom: "", part: "psu", stage: "resolved", path: "spare",
    rma_number: null, rma_opened_at: null, part_received_at: null, sla_breached: 0, breached_stages: "", stage_started_at: null,
    stage_sla_minutes: null, warned_stage_at: null, attempts: 1, opened_at: NOW - 3 * D, closed_at: NOW - 3 * D + 2 * H, ...over,
  };
}

// 10 active devices: 5 Dell, 3 NVIDIA, 2 Arista, plus one passive patch panel that must not count.
const fleet: Asset[] = [
  ...["S1", "S2", "S3", "S4", "S5"].map((s) => asset(s, "Dell")),
  ...["G1", "G2", "G3"].map((s) => asset(s, "NVIDIA", { kind: "gpu" })),
  ...["N1", "N2"].map((s) => asset(s, "Arista", { kind: "network" })),
  asset("P1", "Panduit", { kind: "passive" }),
];
const week = weeklyRange(NOW);

describe("report ranges", () => {
  it("weekly is the 7 days ending now", () => {
    expect(week.to - week.from).toBe(7 * D);
    expect(week.label).toBe("Last 7 days (2026-12-04 to 2026-12-11, UTC)");
  });

  it("ad-hoc takes two UTC dates, both days included, and clips the end to now", () => {
    const r = adhocRange("2026-12-01", "2026-12-03", NOW);
    expect(r.ok && r.range.to - r.range.from).toBe(3 * D);
    const clipped = adhocRange("2026-12-01", "2026-12-31", NOW);
    expect(clipped.ok && clipped.range.to).toBe(NOW);
    expect(clipped.ok && clipped.range.label).toBe("2026-12-01 to 2026-12-31 (UTC)");
  });

  it("rejects bad dates, reversed ranges, future starts, and ranges over a year", () => {
    for (const [a, b] of [["12/01/2026", "2026-12-03"], ["2026-02-31", "2026-03-01"], [null, "2026-12-03"], ["2026-12-03", "2026-12-01"], ["2026-12-20", "2026-12-25"], ["2025-01-01", "2026-12-01"]]) {
      expect(adhocRange(a, b, NOW).ok).toBe(false);
    }
  });
});

describe("availability", () => {
  const from = NOW - 7 * D;

  it("is time-weighted over active devices only, patch panels excluded", () => {
    // One device out for 24 h of a 7-day window across 10 active devices: 24*60 / (10*10080) = 1.43%.
    const p = computePeriod([repair({ opened_at: NOW - 3 * D, closed_at: NOW - 2 * D })], fleet, from, NOW, NOW);
    expect(p.availability_pct).toBe(98.57);
    expect(p.downtime_device_hours).toBe(24);
  });

  it("is 100% with no repairs", () => {
    expect(computePeriod([], fleet, from, NOW, NOW).availability_pct).toBe(100);
  });

  it("clips a repair that started before the window", () => {
    const p = computePeriod([repair({ opened_at: from - 5 * D, closed_at: from + 12 * H })], fleet, from, NOW, NOW);
    expect(p.downtime_device_hours).toBe(12);
  });

  it("counts an open repair out until now, and an escalated one until the end of the period", () => {
    const open = computePeriod([repair({ stage: "awaiting_part", closed_at: null, opened_at: NOW - 6 * H })], fleet, from, NOW, NOW);
    expect(open.downtime_device_hours).toBe(6);
    const escalated = computePeriod([repair({ stage: "escalated", opened_at: NOW - 2 * D, closed_at: NOW - 2 * D + 5 * H })], fleet, from, NOW, NOW);
    expect(escalated.downtime_device_hours).toBe(48);
  });

  it("does not count the same device twice when repairs overlap", () => {
    const a = repair({ id: "R-0001", stage: "escalated", opened_at: NOW - 2 * D, closed_at: NOW - 2 * D + H });
    const b = repair({ id: "R-0002", opened_at: NOW - 1 * D, closed_at: NOW - 1 * D + 2 * H });
    expect(computePeriod([a, b], fleet, from, NOW, NOW).downtime_device_hours).toBe(48);
  });

  it("leaves cancelled repairs out", () => {
    expect(computePeriod([repair({ stage: "cancelled" })], fleet, from, NOW, NOW).availability_pct).toBe(100);
  });
});

describe("repair statistics", () => {
  const repairs = [
    repair({ id: "R-0001", opened_at: NOW - 3 * D, closed_at: NOW - 3 * D + 2 * H }),
    repair({ id: "R-0002", serial: "S2", opened_at: NOW - 2 * D, closed_at: NOW - 2 * D + 4 * H }),
    repair({ id: "R-0003", serial: "S3", opened_at: NOW - 1 * D, closed_at: NOW - 1 * D + 12 * H }),
    repair({ id: "R-0004", serial: "S4", opened_at: NOW - 10 * D, closed_at: NOW - 10 * D + 3 * H }), // previous period
    repair({ id: "R-0005", serial: "S5", stage: "awaiting_replacement", closed_at: null, opened_at: NOW - 2 * H }),
  ];

  it("computes opened, resolved, still open, MTTR and median for the period", () => {
    const p = computePeriod(repairs, fleet, week.from, week.to, NOW);
    expect(p.repairs_opened).toBe(4);
    expect(p.repairs_resolved).toBe(3);
    expect(p.repairs_still_open).toBe(1);
    expect(p.mttr_min).toBe(Math.round((2 + 4 + 12) * 60 / 3));
    expect(p.median_ttr_min).toBe(240);
  });

  it("has no MTTR when nothing resolved", () => {
    expect(computePeriod([], fleet, week.from, week.to, NOW).mttr_min).toBeNull();
  });

  it("compares with the previous period of the same length", () => {
    const r = buildReport({ site: "SEA04", repairs, assets: fleet, now: NOW, range: week });
    expect(r.previous.repairs_opened).toBe(1);
    expect(r.previous_range).toEqual({ from: week.from - 7 * D, to: week.from });
  });
});

describe("repairs by part", () => {
  it("counts parts, shares, paths and MTTR, biggest first, without cancelled repairs", () => {
    const repairs = [
      repair({ id: "R-0001", part: "psu", path: "rma", opened_at: NOW - 3 * D, closed_at: NOW - 3 * D + 10 * H }),
      repair({ id: "R-0002", part: "psu", serial: "S2", path: "spare", opened_at: NOW - 2 * D, closed_at: NOW - 2 * D + 2 * H }),
      repair({ id: "R-0003", part: "dimm", serial: "S3" }),
      repair({ id: "R-0004", part: "fan", serial: "S4", stage: "cancelled" }),
    ];
    const r = buildReport({ site: "SEA04", repairs, assets: fleet, now: NOW, range: week });
    expect(r.by_part.map((x) => [x.part, x.repairs, x.share_pct])).toEqual([["psu", 2, 66.7], ["dimm", 1, 33.3]]);
    expect(r.by_part[0]).toMatchObject({ rma: 1, spare: 1, mttr_min: 360 });
  });
});

describe("vendor scorecard and SLA performance", () => {
  const rma = (over: Partial<Repair>) =>
    repair({ path: "rma", rma_number: "X-1", opened_at: NOW - 3 * D, rma_opened_at: NOW - 3 * D, closed_at: NOW - 2 * D, ...over });
  const repairs = [
    rma({ id: "R-0001", serial: "S1", part_received_at: NOW - 3 * D + 2 * H }), // Dell, on time, 2 h
    rma({ id: "R-0002", serial: "S2", part_received_at: NOW - 3 * D + 4 * H }), // Dell, on time, 4 h
    rma({ id: "R-0003", serial: "S3", part_received_at: NOW - 3 * D + 30 * H, sla_breached: 1, breached_stages: "awaiting_part" }), // Dell, late
    rma({ id: "R-0004", serial: "G1", part: "gpu", part_received_at: NOW - 3 * D + 50 * H, sla_breached: 1, breached_stages: "awaiting_part" }), // NVIDIA, late
    rma({ id: "R-0005", serial: "N1", part: "optic", stage: "awaiting_part", closed_at: null, part_received_at: null, opened_at: NOW - 1 * H, rma_opened_at: NOW - 1 * H }), // Arista, waiting
    repair({ id: "R-0006", serial: "G2", part: "nvme", path: "spare" }), // NVIDIA, spare
  ];
  const r = buildReport({ site: "SEA04", repairs, assets: fleet, now: NOW, range: week });
  const vendor = (name: string) => r.vendors.find((v) => v.vendor === name)!;

  it("scores part delivery by vendor, with waiting RMAs left out of the rate", () => {
    expect(vendor("Dell")).toMatchObject({ repairs: 3, rmas: 3, rmas_on_time: 2, rmas_late: 1, on_time_pct: 66.7, rating: "poor" });
    expect(vendor("Dell").avg_part_delivery_min).toBe(Math.round((2 + 4 + 30) * 60 / 3));
    expect(vendor("NVIDIA")).toMatchObject({ repairs: 2, rmas: 1, rmas_late: 1, on_time_pct: 0, rating: "poor" });
    expect(vendor("Arista")).toMatchObject({ repairs: 1, rmas_waiting: 1, rmas_decided: 0, on_time_pct: null, rating: "n/a" });
  });

  it("treats an RMA that moved past the part stage as delivered even without an arrival time", () => {
    const old = [rma({ id: "R-0001", serial: "S1", part_received_at: null })];
    const v = buildReport({ site: "SEA04", repairs: old, assets: fleet, now: NOW, range: week }).vendors.find((x) => x.vendor === "Dell")!;
    expect(v).toMatchObject({ rmas_on_time: 1, rmas_waiting: 0, avg_part_delivery_min: null });
  });

  it("rates good at 90% and watch from 70%", () => {
    const many = (late: number, total: number) =>
      Array.from({ length: total }, (_, i) =>
        rma({ id: `R-${i}`, serial: "S1", part_received_at: NOW - 3 * D + H, ...(i < late ? { sla_breached: 1, breached_stages: "awaiting_part" } : {}) }),
      );
    const rate = (late: number, total: number) => buildReport({ site: "SEA04", repairs: many(late, total), assets: fleet, now: NOW, range: week }).vendors.find((v) => v.vendor === "Dell")!.rating;
    expect(rate(1, 10)).toBe("good");
    expect(rate(3, 10)).toBe("watch");
    expect(rate(4, 10)).toBe("poor");
  });

  it("normalises repairs by fleet size and lists vendors with no repairs", () => {
    expect(vendor("Dell").fleet_devices).toBe(5);
    expect(vendor("Dell").repairs_per_100_devices).toBe(60);
    expect(vendor("Arista").fleet_devices).toBe(2);
    expect(r.vendors.map((v) => v.vendor)).not.toContain("Panduit"); // passive devices have no fleet count
  });

  it("counts SLA breaches per stage against the repairs that reached that stage", () => {
    const part = r.sla.find((s) => s.stage === "awaiting_part")!;
    expect(part).toMatchObject({ owner: "Vendor", in_scope: 5, breaches: 2, breach_pct: 40 });
    const validation = r.sla.find((s) => s.stage === "awaiting_validation")!;
    expect(validation).toMatchObject({ owner: "Site team", in_scope: 5, breaches: 0 }); // the waiting RMA hasn't reached validation
  });

  it("flags site-side breaches separately from vendor ones", () => {
    const withReplacement = [repair({ breached_stages: "awaiting_replacement", sla_breached: 1 })];
    const rep = buildReport({ site: "SEA04", repairs: withReplacement, assets: fleet, now: NOW, range: week });
    expect(rep.sla.find((s) => s.stage === "awaiting_replacement")).toMatchObject({ owner: "Site team", breaches: 1 });
    expect(rep.period.repairs_with_sla_breach).toBe(1);
  });
});

describe("summary text", () => {
  const repairs = [
    repair({ id: "R-0001", part: "gpu", serial: "G1", path: "rma", rma_opened_at: NOW - 3 * D, part_received_at: NOW - 3 * D + 40 * H, sla_breached: 1, breached_stages: "awaiting_part", closed_at: NOW - 3 * D + 52 * H }),
    repair({ id: "R-0002", part: "dimm", serial: "S1" }),
  ];
  const r = buildReport({ site: "SEA04", repairs, assets: fleet, now: NOW, range: week });

  it("extracts numbers, ignoring thousands separators", () => {
    expect(numbersIn("1,234 devices, 98.5% and 3 repairs")).toEqual([1234, 98.5, 3]);
  });

  it("accepts a summary that restates the facts and rejects an invented number", () => {
    const facts = reportFacts(r);
    expect(ungroundedNumbers(`There were ${r.period.repairs_opened} repairs.`, facts)).toEqual([]);
    expect(ungroundedNumbers("There were 17 repairs and 99.9% availability.", facts)).toEqual([17, 99.9]);
  });

  it("builds a template summary that only restates computed numbers", () => {
    const summary = templateSummary(r);
    expect(summary).toContain("2 repairs were opened");
    expect(summary).toContain("Vendors needing attention on part delivery: NVIDIA (1 of 1 RMA parts late, 0% on time)");
    expect(ungroundedNumbers(summary, reportFacts(r))).toEqual([]);
  });

  it("has a template summary for an empty period", () => {
    const empty = buildReport({ site: "SEA04", repairs: [], assets: fleet, now: NOW, range: week });
    expect(templateSummary(empty)).toContain("No repairs were opened");
    expect(ungroundedNumbers(templateSummary(empty), reportFacts(empty))).toEqual([]);
  });

  it("renders Markdown with every section", () => {
    const md = reportMarkdown(r, "Summary text.");
    for (const h of ["# SEA04 weekly business review", "## Summary", "## Key numbers", "## Repairs by part", "## SLA performance", "## Vendor scorecard", "## Repairs in this period", "## How the numbers are calculated"]) {
      expect(md).toContain(h);
    }
    expect(md).toContain("Summary text.");
    const adhoc = adhocRange("2026-12-01", "2026-12-03", NOW);
    if (!adhoc.ok) throw new Error("range");
    expect(reportMarkdown(buildReport({ site: "SEA04", repairs, assets: fleet, now: NOW, range: adhoc.range }), "x")).toContain("# SEA04 ad-hoc report");
  });
});

describe("with the demo site", () => {
  it("builds a report from the seeded assets without errors", () => {
    const assets = seedAssets("SEA04");
    const r = buildReport({ site: "SEA04", repairs: [], assets, now: NOW, range: week });
    expect(r.current.devices_active).toBeGreaterThan(100);
    expect(r.period.availability_pct).toBe(100);
  });
});

describe("AI summary guard", () => {
  const facts = "Availability: 99.5%. Repairs opened: 4.";
  const fallback = "Written in code.";
  const fakeAi = (response: unknown, fail = false) =>
    ({ run: async () => { if (fail) throw new Error("model down"); return { response }; } }) as unknown as Ai;

  it("uses the model's summary when every number is in the facts", async () => {
    const out = await writeReportSummary(fakeAi("Availability was 99.5% with 4 repairs opened."), facts, fallback);
    expect(out).toEqual({ text: "Availability was 99.5% with 4 repairs opened.", source: "llm" });
  });

  it("falls back to the code summary when the model invents a number", async () => {
    const out = await writeReportSummary(fakeAi("Availability was 99.9% with 4 repairs opened."), facts, fallback);
    expect(out).toEqual({ text: fallback, source: "template" });
  });

  it("falls back when the model errors or returns nothing", async () => {
    expect((await writeReportSummary(fakeAi("", false), facts, fallback)).source).toBe("template");
    expect((await writeReportSummary(fakeAi("x", true), facts, fallback)).source).toBe("template");
  });
});

describe("spreadsheet export", () => {
  const repairs = [
    repair({ id: "R-0001", part: "gpu", serial: "G1", path: "rma", rma_number: "NV-1", rma_opened_at: NOW - 3 * D, part_received_at: NOW - 3 * D + 40 * H, sla_breached: 1, breached_stages: "awaiting_part", closed_at: NOW - 3 * D + 52 * H }),
    repair({ id: "R-0002", part: "dimm", serial: "S1" }),
  ];
  const r = buildReport({ site: "SEA04", repairs, assets: fleet, now: NOW, range: week });

  it("keeps numbers as numbers, in minutes and percent, with empty cells for missing values", () => {
    const vendors = reportTable(r, "vendors");
    expect(vendors[0][0]).toBe("Vendor");
    const nvidia = vendors.find((row) => row[0] === "NVIDIA")!;
    expect(nvidia.slice(1, 5)).toEqual([3, 1, 33.3, 1]);
    expect(typeof nvidia[9]).toBe("number");
    const dell = vendors.find((row) => row[0] === "Dell")!;
    expect(dell[8]).toBeNull(); // no RMAs, so no on-time rate
    expect(toDelimited([["a", null, 2]], "csv")).toBe("a,,2\r\n");
  });

  it("quotes commas, quotes and line breaks in CSV, and flattens them in TSV", () => {
    expect(toDelimited([['x, "y"', "two\nlines"]], "csv")).toBe('"x, ""y""","two\nlines"\r\n');
    expect(toDelimited([["a\tb", "two\nlines"]], "tsv")).toBe("a b\ttwo lines\n");
  });

  it("stops text from being read as a spreadsheet formula, but leaves numbers alone", () => {
    const csv = toDelimited([["=SUM(A1)", "+1", "-2", "@x", -0.38, "normal-text"]], "csv");
    expect(csv).toBe("'=SUM(A1),'+1,'-2,'@x,-0.38,normal-text\r\n");
    expect(toDelimited([["=1+1"]], "tsv")).toBe("'=1+1\n");
  });

  it("builds every section, and the whole report with a title above each table", () => {
    for (const s of ["summary", "parts", "sla", "vendors", "repairs"] as const) expect(reportTable(r, s).length).toBeGreaterThan(1);
    const all = reportTable(r, "all").map((row) => row[0]);
    for (const t of ["SEA04 weekly business review", "Key numbers", "Repairs by part", "SLA performance", "Vendor scorecard", "Repairs in this period"]) expect(all).toContain(t);
    const repairRows = reportTable(r, "repairs");
    expect(repairRows[1]).toContain("NV-1");
    expect(repairRows[1][repairRows[1].length - 1]).toBe("Part delivery");
  });

  it("names files by site, period and section", () => {
    expect(exportFileName(r, "all", "csv")).toBe("SEA04-weekly-report-2026-12-11.csv");
    expect(exportFileName(r, "vendors", "tsv")).toBe("SEA04-weekly-report-2026-12-11-vendors.tsv");
    const adhoc = adhocRange("2026-12-01", "2026-12-03", NOW);
    if (!adhoc.ok) throw new Error("range");
    expect(exportFileName(buildReport({ site: "SEA04", repairs, assets: fleet, now: NOW, range: adhoc.range }), "all", "csv")).toBe("SEA04-report-2026-12-01-to-2026-12-03.csv");
  });

  it("recognises only the known sections", () => {
    expect(isExportSection("vendors")).toBe(true);
    expect(isExportSection("../etc")).toBe(false);
  });
});
