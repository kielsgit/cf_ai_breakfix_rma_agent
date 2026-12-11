import { describe, expect, it } from "vitest";
import { seedAssets } from "../src/data";
import { fallbackIntent, reconcileIntent, type Intent } from "../src/llm";
import {
  availabilityPct,
  findAsset,
  formatMinutes,
  guessPart,
  mttrMinutes,
  parseAssetRef,
  pickRepairForEvent,
  stageSla,
  validSlaMinutes,
  type Repair,
} from "../src/logic";

const assets = seedAssets("SEA04");
const NOW = Date.parse("2026-12-10T12:00:00Z");

function repair(over: Partial<Repair>): Repair {
  return {
    id: "R-0001", workflow_id: "wf", serial: "SN-X", hostname: "sea04-r12-u18", symptom: "", part: "psu",
    stage: "awaiting_part", path: null, rma_number: null, rma_opened_at: null, part_received_at: null, sla_breached: 0, breached_stages: "",
    stage_started_at: null, stage_sla_minutes: null, warned_stage_at: null, attempts: 1, opened_at: NOW - 3_600_000, closed_at: null, ...over,
  };
}

describe("seed data", () => {
  it("builds a 20-cabinet site in two rows: unique serials, hostnames on everything but patch panels", () => {
    expect(assets).toHaveLength(271);
    expect(new Set(assets.map((a) => a.rack)).size).toBe(20);
    expect(new Set(assets.map((a) => a.serial)).size).toBe(271);
    const active = assets.filter((a) => a.kind !== "passive");
    expect(active).toHaveLength(243);
    expect(new Set(active.map((a) => a.hostname)).size).toBe(243);
    expect(new Set(assets.filter((a) => a.rack <= 10).map((a) => a.row))).toEqual(new Set(["A"]));
    expect(new Set(assets.filter((a) => a.rack > 10).map((a) => a.row))).toEqual(new Set(["B"]));
    expect(assets.filter((a) => a.kind === "passive").every((a) => a.hostname === "")).toBe(true);
    const kinds = (rack: number) => new Set(assets.filter((a) => a.rack === rack).map((a) => a.kind));
    expect(kinds(10)).toEqual(new Set(["passive", "network", "gpu", "management", "compute"])); // GPU cabinets also hold CPU nodes
    expect(kinds(12)).toEqual(new Set(["passive", "network", "compute"]));
    expect(kinds(13)).toEqual(new Set(["passive", "network", "management", "storage"]));
  });
});

describe("findAsset", () => {
  it("matches by hostname, case-insensitive", () => {
    expect(findAsset(assets, { hostname: "SEA04-R12-U18" })?.rack).toBe(12);
  });
  it("matches by serial", () => {
    expect(findAsset(assets, { serial: "sn-sea041009" })?.hostname).toBe("sea04-r10-con01");
    expect(findAsset(assets, { hostname: "sea04-r01-core01" })?.kind).toBe("network");
  });
  it("matches a U position inside a multi-U GPU server", () => {
    // DGX H100s are 8U; the one at U10 occupies U10-U17, so U14 is the same server.
    expect(findAsset(assets, { rack: 10, u: 14 })?.hostname).toBe("sea04-r10-u10");
    expect(findAsset(assets, { rack: 10, u: 14 })?.model).toContain("DGX H100");
  });
  it("returns null for an unknown server", () => {
    expect(findAsset(assets, { hostname: "sea04-r99-u1" })).toBeNull();
  });
});

describe("parseAssetRef and guessPart (LLM fallback)", () => {
  it("reads hostname and part from free text", () => {
    const text = "sea04-r12-u18 won't POST, amber light on PSU2";
    expect(parseAssetRef(text).hostname).toBe("sea04-r12-u18");
    expect(guessPart(text)).toBe("psu");
  });
  it("reads rack and U", () => {
    expect(parseAssetRef("rack 11 U6 has ECC errors")).toMatchObject({ rack: 11, u: 6 });
    expect(guessPart("rack 11 U6 has ECC errors")).toBe("dimm");
  });
});

describe("fallbackIntent", () => {
  it("classifies a failure report", () => {
    const i = fallbackIntent("rack 11 U6 is throwing uncorrectable ECC errors on DIMM B2");
    expect(i).toMatchObject({ intent: "report_failure", rack: 11, u: 6, suspected_part: "dimm" });
  });
  it("classifies repair steps", () => {
    expect(fallbackIntent("the RMA part arrived for R-0004").step_event).toBe("part_received");
    expect(fallbackIntent("swapped the PSU").step_event).toBe("part_replaced");
    expect(fallbackIntent("burn-in passed, looks healthy").step_event).toBe("validation_passed");
    expect(fallbackIntent("validation failed again").step_event).toBe("validation_failed");
    expect(fallbackIntent("the RMA part arrived for R-0004").repair_id).toBe("R-0004");
  });
  it("classifies a status question", () => {
    expect(fallbackIntent("what's our availability?").intent).toBe("status_question");
  });
});

describe("metrics", () => {
  it("counts degraded as available and in-repair or down as not", () => {
    const set = assets.filter((a) => a.kind === "compute").slice(0, 4).map((a, i) => ({ ...a, status: (["in_service", "degraded", "in_repair", "down"] as const)[i] }));
    expect(availabilityPct(set)).toBe(50);
  });
  it("leaves passive devices such as patch panels out of availability", () => {
    const panel = assets.find((a) => a.kind === "passive")!;
    const server = { ...assets.find((a) => a.kind === "compute")!, status: "down" as const };
    expect(availabilityPct([panel, server])).toBe(0);
  });
  it("averages time to repair over resolved repairs in the window", () => {
    const repairs = [
      repair({ stage: "resolved", opened_at: NOW - 5 * 3_600_000, closed_at: NOW - 3 * 3_600_000 }), // 120 min
      repair({ stage: "resolved", opened_at: NOW - 2 * 3_600_000, closed_at: NOW - 3_600_000 }), // 60 min
      repair({ stage: "resolved", opened_at: NOW - 60 * 86_400_000, closed_at: NOW - 59 * 86_400_000 }), // outside window
      repair({ stage: "awaiting_part" }),
    ];
    expect(mttrMinutes(repairs, NOW)).toBe(90);
    expect(mttrMinutes([], NOW)).toBeNull();
  });
});

describe("stageSla", () => {
  it("is null when the repair isn't in a waiting stage", () => {
    expect(stageSla(repair({ stage: "verifying", stage_started_at: NOW, stage_sla_minutes: 5 }), NOW)).toBeNull();
    expect(stageSla(repair({ stage: "resolved", stage_started_at: NOW, stage_sla_minutes: 5 }), NOW)).toBeNull();
  });
  it("counts down from when the current stage started, using the target captured then", () => {
    const r = repair({ stage: "awaiting_replacement", stage_started_at: NOW - 2 * 60_000, stage_sla_minutes: 5 });
    expect(stageSla(r, NOW)).toMatchObject({ stage: "awaiting_replacement", minutes: 5, remaining_ms: 3 * 60_000, breached: false });
    expect(stageSla(r, NOW + 4 * 60_000)?.breached).toBe(true);
  });
  it("keeps a recorded breach for the current stage", () => {
    const r = repair({ stage: "awaiting_part", stage_started_at: NOW, stage_sla_minutes: 60, breached_stages: "awaiting_part" });
    expect(stageSla(r, NOW)?.breached).toBe(true);
  });
});

describe("validSlaMinutes", () => {
  it("accepts whole minutes from 1 to 7 days, from numbers or form strings", () => {
    expect(validSlaMinutes(5)).toBe(5);
    expect(validSlaMinutes("240")).toBe(240);
    expect(validSlaMinutes(10_080)).toBe(10_080);
  });
  it("rejects zero, negatives, fractions, over 7 days, and junk", () => {
    for (const bad of [0, -5, 2.5, 10_081, "", "abc", null, undefined]) expect(validSlaMinutes(bad)).toBeNull();
  });
});

describe("pickRepairForEvent", () => {
  const open = [
    repair({ id: "R-0004", stage: "awaiting_part" }),
    repair({ id: "R-0005", stage: "awaiting_replacement" }),
    repair({ id: "R-0006", stage: "awaiting_replacement" }),
  ];
  it("picks the only repair waiting for that step", () => {
    expect(pickRepairForEvent(open, "part_received")?.id).toBe("R-0004");
  });
  it("returns null when two repairs could match and none is named", () => {
    expect(pickRepairForEvent(open, "part_replaced")).toBeNull();
    expect(pickRepairForEvent(open, "part_replaced", "r-0006")?.id).toBe("R-0006");
  });
  it("refuses an event the named repair isn't waiting for", () => {
    expect(pickRepairForEvent(open, "part_replaced", "R-0004")).toBeNull();
  });
});

describe("reconcileIntent (checks the model's answer before acting)", () => {
  const llm = (over: Partial<Intent>): Intent => ({
    intent: "other", hostname: null, rack: null, u: null, serial: null, symptom: null, suspected_part: null,
    step_event: null, repair_id: null, reply: null, source: "llm", ...over,
  });

  it("turns a failure report the model called a status question into a repair", () => {
    // Seen live: Llama 3.3 answered this from the spares list instead of opening a repair.
    const text = "sea04-r12-u18 won't POST, amber light on PSU2";
    const out = reconcileIntent(llm({ intent: "status_question", reply: "There are no spare PSUs." }), fallbackIntent(text), text);
    expect(out).toMatchObject({ intent: "report_failure", hostname: "sea04-r12-u18", suspected_part: "psu", reply: null });
    expect(out.symptom).toBe(text);
  });

  it("leaves a real question about a server alone", () => {
    const text = "is sea04-r12-u18 still waiting on its RMA?";
    expect(reconcileIntent(llm({ intent: "status_question" }), fallbackIntent(text), text).intent).toBe("status_question");
  });

  it("keeps the model's fields and fills only what it missed", () => {
    const text = "rack 11 U6 is throwing ECC errors on DIMM B2";
    const out = reconcileIntent(llm({ intent: "report_failure", rack: 11, u: 6 }), fallbackIntent(text), text);
    expect(out).toMatchObject({ intent: "report_failure", rack: 11, u: 6, suspected_part: "dimm" });
  });

  it("fills a missing step event from the rules", () => {
    const text = "swapped the PSU on R-0004";
    expect(reconcileIntent(llm({ intent: "step_update" }), fallbackIntent(text), text)).toMatchObject({
      intent: "step_update", step_event: "part_replaced", repair_id: "R-0004",
    });
  });
});

describe("formatMinutes", () => {
  it("formats minutes, hours, and days", () => {
    expect(formatMinutes(0)).toBe("under 1 min");
    expect(formatMinutes(45)).toBe("45 min");
    expect(formatMinutes(240)).toBe("4 h");
    expect(formatMinutes(90)).toBe("1 h 30 min");
    expect(formatMinutes(1440)).toBe("1 d");
    expect(formatMinutes(10_080)).toBe("7 d");
    expect(formatMinutes(1530)).toBe("1 d 1 h 30 min");
    expect(formatMinutes(null)).toBe("n/a");
  });
});

describe("review fixes", () => {
  it("doesn't read a server model like R760 as a rack number", () => {
    expect(parseAssetRef("the R760 in rack 12 U6 has a bad DIMM")).toMatchObject({ rack: 12, u: 6 });
    expect(findAsset(assets, parseAssetRef("the R760 in rack 12 U6 has a bad DIMM"))?.hostname).toBe("sea04-r12-u6");
    expect(parseAssetRef("PowerEdge R7625 in SEA04-R13 U32").rack).toBe(13);
    expect(parseAssetRef("R760 throwing errors").rack).toBeUndefined();
  });
});
