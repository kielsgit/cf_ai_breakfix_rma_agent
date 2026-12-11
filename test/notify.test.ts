import { describe, expect, it } from "vitest";
import { isCriticalAsset, route, warningTime, type NotifyContext } from "../src/notify";

const ctx = (over: Partial<NotifyContext> = {}): NotifyContext => ({
  site: "SEA04", repairId: "R-0004", hostname: "sea04-r12-u18", part: "psu", vendor: "Dell", critical: false,
  rma: "DL-48227", slaText: "4 h", ...over,
});
const channels = (ds: ReturnType<typeof route>) => ds.map((d) => `${d.channel}:${d.urgency}`);

describe("warningTime", () => {
  it("fires at 75% of the stage SLA", () => {
    expect(warningTime(0, 60)).toBe(45 * 60_000);
    expect(warningTime(1000, 1)).toBe(1000 + 45_000);
  });
});

describe("isCriticalAsset", () => {
  it("treats GPU servers and network switches as critical, and nothing else", () => {
    expect(isCriticalAsset("gpu")).toBe(true);
    expect(isCriticalAsset("network")).toBe(true);
    for (const k of ["compute", "storage", "management", "passive"] as const) expect(isCriticalAsset(k)).toBe(false);
  });
});

describe("route", () => {
  it("keeps routine updates in the site chat channel", () => {
    expect(channels(route("repair_opened", ctx()))).toEqual(["chat:info"]);
    expect(channels(route("part_received", ctx()))).toEqual(["chat:info"]);
    expect(route("repair_opened", ctx())[0].audience).toBe("Site team (#sea04-ops)");
  });

  it("pages on-call when a GPU node goes down", () => {
    const out = route("repair_opened", ctx({ critical: true, hostname: "sea04-r10-u10", part: "gpu", kindLabel: "GPU server" }));
    expect(channels(out)).toEqual(["chat:info", "page:urgent"]);
    expect(out[1]).toMatchObject({ audience: "On-call manager (PagerDuty)", action: "trigger" });
    expect(out[1].message).toContain("GPU server out of service");
  });

  it("warns the vendor by email before a part delivery breach, and the engineer in chat for other stages", () => {
    expect(channels(route("sla_warning", ctx({ stage: "awaiting_part", minutesLeft: 60 })))).toEqual(["email:act_soon", "chat:act_soon"]);
    const w = route("sla_warning", ctx({ stage: "awaiting_replacement", minutesLeft: 15 }));
    expect(channels(w)).toEqual(["chat:act_soon"]);
    expect(w[0].message).toContain("15 min left on the replacement SLA");
  });

  it("escalates a part delivery breach to the vendor account team", () => {
    const out = route("sla_breach", ctx({ stage: "awaiting_part" }));
    expect(out[0]).toMatchObject({ channel: "email", audience: "Dell account team", urgency: "escalation" });
  });

  it("escalates other breaches to the site lead, and pages only for GPU nodes", () => {
    expect(channels(route("sla_breach", ctx({ stage: "awaiting_validation" })))).toEqual(["chat:escalation"]);
    expect(channels(route("sla_breach", ctx({ stage: "awaiting_validation", critical: true })))).toEqual(["chat:escalation", "page:urgent"]);
  });

  it("closes an open page automatically when the repair is resolved", () => {
    expect(channels(route("repair_resolved", ctx()))).toEqual(["chat:info"]);
    const out = route("repair_resolved", ctx({ paged: true }));
    expect(out[1]).toMatchObject({ channel: "page", action: "resolve" });
  });

  it("pages on-call and emails the vendor when a repair escalates to vendor engineering", () => {
    expect(channels(route("repair_escalated", ctx()))).toEqual(["page:urgent", "email:escalation", "chat:escalation"]);
  });
});
