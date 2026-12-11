// Weekly business review and vendor scorecard. Every number in a report is computed here, from the
// repair records and DCIM assets. The LLM only writes the summary from the facts this file produces,
// and `ungroundedNumbers` rejects any summary that contains a number that isn't in those facts.
// No Cloudflare imports, so this file is unit tested directly with Vitest.
import {
  SLA_SHORT,
  SLA_STAGES,
  activeAssets,
  breachedStages,
  formatMinutes,
  type Asset,
  type PartType,
  type Repair,
  type SlaStage,
} from "./logic";

const MIN = 60_000;
const DAY = 86_400_000;
export const MAX_REPORT_DAYS = 366;

/** Vendor scorecard rating, from the share of RMA parts delivered inside the part delivery SLA. */
export const SCORE_GOOD_PCT = 90;
export const SCORE_WATCH_PCT = 70;
export type Rating = "good" | "watch" | "poor" | "n/a";

// ---------- Report periods ----------

export interface ReportRange {
  kind: "weekly" | "adhoc";
  from: number; // epoch ms, inclusive
  to: number; // epoch ms, exclusive; never later than "now"
  label: string;
}

const iso = (ts: number) => new Date(ts).toISOString().slice(0, 10);

/** The one-button weekly report: the 7 days ending now. */
export function weeklyRange(now: number): ReportRange {
  const from = now - 7 * DAY;
  return { kind: "weekly", from, to: now, label: `Last 7 days (${iso(from)} to ${iso(now)}, UTC)` };
}

function parseDay(x: unknown): number | null {
  if (typeof x !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(x)) return null;
  const ts = Date.parse(`${x}T00:00:00Z`);
  return Number.isNaN(ts) || iso(ts) !== x ? null : ts; // rejects 2026-02-31 and the like
}

/** An ad-hoc range from two dates (YYYY-MM-DD, UTC, both days included). The end is clipped to now. */
export function adhocRange(from: unknown, to: unknown, now: number): { ok: true; range: ReportRange } | { ok: false; error: string } {
  const start = parseDay(from);
  const endDay = parseDay(to);
  if (start == null || endDay == null) return { ok: false, error: "Give the dates as YYYY-MM-DD, for example 2026-12-01." };
  if (endDay < start) return { ok: false, error: "The end date is before the start date." };
  if ((endDay - start) / DAY + 1 > MAX_REPORT_DAYS) return { ok: false, error: `Reports cover at most ${MAX_REPORT_DAYS} days.` };
  if (start >= now) return { ok: false, error: "The start date is in the future." };
  const end = Math.min(endDay + DAY, now);
  return { ok: true, range: { kind: "adhoc", from: start, to: end, label: `${iso(start)} to ${iso(endDay)} (UTC)` } };
}

// ---------- Report shape ----------

export interface PeriodStats {
  from: number;
  to: number;
  repairs_opened: number;
  repairs_resolved: number; // closed as resolved inside the period
  repairs_escalated: number; // opened in the period and escalated to vendor engineering
  repairs_still_open: number; // opened in the period and not closed yet
  mttr_min: number | null; // mean time to repair, repairs resolved in the period
  median_ttr_min: number | null;
  availability_pct: number | null; // time-weighted, see METHOD
  downtime_device_hours: number;
  rmas_opened: number;
  rma_on_time_pct: number | null; // part delivery SLA, over RMAs whose outcome is known
  avg_part_delivery_min: number | null;
  repairs_with_sla_breach: number;
}

export interface PartRow {
  part: PartType;
  repairs: number;
  share_pct: number;
  rma: number;
  spare: number;
  mttr_min: number | null;
}

export interface VendorRow {
  vendor: string;
  fleet_devices: number;
  repairs: number;
  repairs_per_100_devices: number | null;
  rmas: number;
  rmas_decided: number; // part delivered, or SLA already missed
  rmas_on_time: number;
  rmas_late: number;
  rmas_waiting: number; // inside the SLA and still waiting on the part
  on_time_pct: number | null;
  avg_part_delivery_min: number | null;
  mttr_min: number | null;
  escalated: number;
  repairs_with_sla_breach: number;
  rating: Rating;
}

export interface SlaRow {
  stage: SlaStage;
  label: string;
  owner: string;
  in_scope: number; // repairs that reached this stage
  breaches: number;
  breach_pct: number | null;
}

export interface RepairRow {
  id: string;
  hostname: string;
  part: PartType;
  vendor: string;
  path: "spare" | "rma" | null;
  rma_number: string | null;
  stage: string;
  opened_at: number;
  closed_at: number | null;
  time_to_repair_min: number | null;
  breached: SlaStage[];
}

export interface Report {
  site: string;
  generated_at: number;
  range: ReportRange;
  previous_range: { from: number; to: number };
  period: PeriodStats;
  previous: PeriodStats;
  current: { availability_pct: number | null; devices_active: number; devices_out: number };
  by_part: PartRow[];
  vendors: VendorRow[];
  sla: SlaRow[];
  repairs: RepairRow[];
  repairs_truncated: number; // repairs left out of the list to keep it short
  method: string[];
}

export const METHOD = [
  "Availability is time-weighted: a device counts as out from the moment its repair opens until it is resolved (an escalated repair counts as out until the end of the period), divided by all active devices times the period. Passive devices such as patch panels are excluded.",
  "Time to repair is open to resolved. It covers repairs resolved inside the period.",
  "Part delivery on time = RMAs whose part arrived inside the SLA, over RMAs whose outcome is known (part arrived, or the SLA is already missed). RMAs still waiting inside the SLA are listed separately.",
  `Vendor rating: good at ${SCORE_GOOD_PCT}% on time or better, watch from ${SCORE_WATCH_PCT}%, poor below that, n/a with no RMA outcome yet.`,
  "Repairs are attributed to the vendor of the failed device. Cancelled repairs are left out.",
];

const MAX_LISTED_REPAIRS = 25;

// ---------- Calculations ----------

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
};
const pct = (num: number, den: number) => (den > 0 ? round1((num / den) * 100) : null);

const inRange = (ts: number | null, from: number, to: number) => ts != null && ts >= from && ts < to;
const minutesBetween = (a: number, b: number) => Math.round((b - a) / MIN);

function counted(repairs: Repair[]): Repair[] {
  return repairs.filter((r) => r.stage !== "cancelled");
}

function vendorOf(assets: Asset[], r: Repair): string {
  return assets.find((a) => a.serial === r.serial)?.vendor ?? "Unknown";
}

/** Did the repair get as far as this SLA stage? Used as the denominator for each stage's breach rate. */
export function reachedStage(r: Repair, stage: SlaStage): boolean {
  if (stage === "awaiting_part") return r.path === "rma";
  if (stage === "awaiting_replacement") return r.stage !== "verifying" && r.stage !== "awaiting_part";
  return r.stage === "awaiting_validation" || r.stage === "resolved" || r.stage === "escalated";
}

function partDeliveryMinutes(r: Repair): number | null {
  return r.rma_opened_at != null && r.part_received_at != null && r.part_received_at >= r.rma_opened_at
    ? minutesBetween(r.rma_opened_at, r.part_received_at)
    : null;
}

/** RMA outcome for the part delivery SLA: on time, late, or still waiting. */
function rmaOutcome(r: Repair): "on_time" | "late" | "waiting" {
  if (breachedStages(r).includes("awaiting_part")) return "late";
  // Repairs closed before the arrival time was recorded still got their part if they moved past the part stage.
  const movedOn = r.stage !== "awaiting_part" && r.stage !== "verifying";
  return r.part_received_at != null || movedOn ? "on_time" : "waiting";
}

/**
 * Device-minutes of outage inside [from, to), from the repair records. Overlapping repairs on the same
 * device are merged so a device is never counted as out twice at the same moment.
 */
function downtimeMinutes(repairs: Repair[], assets: Asset[], from: number, to: number, now: number): number {
  const active = new Set(activeAssets(assets).map((a) => a.serial));
  const bySerial = new Map<string, [number, number][]>();
  for (const r of repairs) {
    if (r.stage === "cancelled" || !active.has(r.serial)) continue;
    const end = r.stage === "resolved" ? (r.closed_at ?? now) : r.stage === "escalated" ? Infinity : now;
    const a = Math.max(r.opened_at, from);
    const b = Math.min(end, to);
    if (b <= a) continue;
    const list = bySerial.get(r.serial) ?? [];
    list.push([a, b]);
    bySerial.set(r.serial, list);
  }
  let total = 0;
  for (const spans of bySerial.values()) {
    spans.sort((x, y) => x[0] - y[0]);
    let [curA, curB] = spans[0];
    for (const [a, b] of spans.slice(1)) {
      if (a <= curB) curB = Math.max(curB, b);
      else {
        total += curB - curA;
        [curA, curB] = [a, b];
      }
    }
    total += curB - curA;
  }
  return total / MIN;
}

export function computePeriod(repairs: Repair[], assets: Asset[], from: number, to: number, now: number): PeriodStats {
  const all = counted(repairs);
  const opened = all.filter((r) => inRange(r.opened_at, from, to));
  const resolved = all.filter((r) => r.stage === "resolved" && inRange(r.closed_at, from, to));
  const ttr = resolved.map((r) => minutesBetween(r.opened_at, r.closed_at!));
  const rmas = opened.filter((r) => r.path === "rma" && inRange(r.rma_opened_at, from, to));
  const outcomes = rmas.map(rmaOutcome);
  const decided = outcomes.filter((o) => o !== "waiting").length;
  const onTime = outcomes.filter((o) => o === "on_time").length;
  const delivery = rmas.map(partDeliveryMinutes).filter((m): m is number => m != null);
  const active = activeAssets(assets).length;
  const windowMin = (to - from) / MIN;
  const downtime = downtimeMinutes(repairs, assets, from, to, now);
  return {
    from,
    to,
    repairs_opened: opened.length,
    repairs_resolved: resolved.length,
    repairs_escalated: opened.filter((r) => r.stage === "escalated").length,
    repairs_still_open: opened.filter((r) => r.closed_at == null).length,
    mttr_min: mean(ttr),
    median_ttr_min: median(ttr),
    availability_pct: active > 0 && windowMin > 0 ? round2(100 * (1 - downtime / (active * windowMin))) : null,
    downtime_device_hours: round1(downtime / 60),
    rmas_opened: rmas.length,
    rma_on_time_pct: pct(onTime, decided),
    avg_part_delivery_min: mean(delivery),
    repairs_with_sla_breach: opened.filter((r) => breachedStages(r).length > 0).length,
  };
}

function rate(onTimePct: number | null): Rating {
  if (onTimePct == null) return "n/a";
  return onTimePct >= SCORE_GOOD_PCT ? "good" : onTimePct >= SCORE_WATCH_PCT ? "watch" : "poor";
}

export function buildReport(input: { site: string; repairs: Repair[]; assets: Asset[]; now: number; range: ReportRange }): Report {
  const { site, repairs, assets, now, range } = input;
  const { from, to } = range;
  const span = to - from;
  const period = computePeriod(repairs, assets, from, to, now);
  const previous = computePeriod(repairs, assets, from - span, from, now);
  const opened = counted(repairs).filter((r) => inRange(r.opened_at, from, to));

  const by_part: PartRow[] = [...new Set(opened.map((r) => r.part))]
    .map((part) => {
      const rows = opened.filter((r) => r.part === part);
      const ttr = rows.filter((r) => r.stage === "resolved" && r.closed_at != null).map((r) => minutesBetween(r.opened_at, r.closed_at!));
      return {
        part,
        repairs: rows.length,
        share_pct: pct(rows.length, opened.length) ?? 0,
        rma: rows.filter((r) => r.path === "rma").length,
        spare: rows.filter((r) => r.path === "spare").length,
        mttr_min: mean(ttr),
      };
    })
    .sort((a, b) => b.repairs - a.repairs || a.part.localeCompare(b.part));

  const active = activeAssets(assets);
  const vendorNames = [...new Set([...active.map((a) => a.vendor), ...opened.map((r) => vendorOf(assets, r))])];
  const vendors: VendorRow[] = vendorNames
    .map((vendor) => {
      const rows = opened.filter((r) => vendorOf(assets, r) === vendor);
      const rmas = rows.filter((r) => r.path === "rma");
      const outcomes = rmas.map(rmaOutcome);
      const onTime = outcomes.filter((o) => o === "on_time").length;
      const late = outcomes.filter((o) => o === "late").length;
      const fleet = active.filter((a) => a.vendor === vendor).length;
      const onTimePct = pct(onTime, onTime + late);
      const ttr = rows.filter((r) => r.stage === "resolved" && r.closed_at != null).map((r) => minutesBetween(r.opened_at, r.closed_at!));
      return {
        vendor,
        fleet_devices: fleet,
        repairs: rows.length,
        repairs_per_100_devices: fleet > 0 ? round1((rows.length / fleet) * 100) : null,
        rmas: rmas.length,
        rmas_decided: onTime + late,
        rmas_on_time: onTime,
        rmas_late: late,
        rmas_waiting: outcomes.filter((o) => o === "waiting").length,
        on_time_pct: onTimePct,
        avg_part_delivery_min: mean(rmas.map(partDeliveryMinutes).filter((m): m is number => m != null)),
        mttr_min: mean(ttr),
        escalated: rows.filter((r) => r.stage === "escalated").length,
        repairs_with_sla_breach: rows.filter((r) => breachedStages(r).length > 0).length,
        rating: rate(onTimePct),
      };
    })
    .sort((a, b) => b.repairs - a.repairs || a.vendor.localeCompare(b.vendor));

  const sla: SlaRow[] = SLA_STAGES.map((stage) => {
    const scope = opened.filter((r) => reachedStage(r, stage));
    const breaches = scope.filter((r) => breachedStages(r).includes(stage)).length;
    return {
      stage,
      label: SLA_SHORT[stage],
      owner: stage === "awaiting_part" ? "Vendor" : "Site team",
      in_scope: scope.length,
      breaches,
      breach_pct: pct(breaches, scope.length),
    };
  });

  const rows: RepairRow[] = opened.map((r) => ({
    id: r.id,
    hostname: r.hostname,
    part: r.part,
    vendor: vendorOf(assets, r),
    path: r.path,
    rma_number: r.rma_number,
    stage: r.stage,
    opened_at: r.opened_at,
    closed_at: r.closed_at,
    time_to_repair_min: r.stage === "resolved" && r.closed_at != null ? minutesBetween(r.opened_at, r.closed_at) : null,
    breached: breachedStages(r),
  }));
  rows.sort((a, b) => b.opened_at - a.opened_at);

  const out = active.filter((a) => a.status === "in_repair" || a.status === "down").length;
  return {
    site,
    generated_at: now,
    range,
    previous_range: { from: from - span, to: from },
    period,
    previous,
    current: {
      availability_pct: active.length ? round2((100 * (active.length - out)) / active.length) : null,
      devices_active: active.length,
      devices_out: out,
    },
    by_part,
    vendors,
    sla,
    repairs: rows.slice(0, MAX_LISTED_REPAIRS),
    repairs_truncated: Math.max(0, rows.length - MAX_LISTED_REPAIRS),
    method: METHOD,
  };
}

// ---------- Text: facts for the LLM, the fallback summary, and the copyable report ----------

const f = (v: number | null, unit = "") => (v == null ? "n/a" : `${v}${unit}`);
const dur = (m: number | null) => formatMinutes(m);

function signed(now: number | null, before: number | null, unit = ""): string {
  if (now == null || before == null) return "no comparison";
  const d = round2(now - before);
  return d === 0 ? "no change" : `${d > 0 ? "+" : ""}${d}${unit}`;
}

/** The facts the LLM may use. Everything is computed above; the model restates, never calculates. */
export function reportFacts(r: Report): string {
  const p = r.period;
  const q = r.previous;
  const lines = [
    `Site ${r.site}. Period: ${r.range.label}. Previous period of the same length: ${iso(r.previous_range.from)} to ${iso(r.previous_range.to)}.`,
    `Availability: ${f(p.availability_pct, "%")} (previous ${f(q.availability_pct, "%")}, change ${signed(p.availability_pct, q.availability_pct, " points")}). Device-hours out of service: ${p.downtime_device_hours}.`,
    `Right now: ${r.current.devices_out} of ${r.current.devices_active} devices are out of service.`,
    `Repairs opened: ${p.repairs_opened} (previous ${q.repairs_opened}). Resolved: ${p.repairs_resolved}. Escalated to vendor engineering: ${p.repairs_escalated}. Still open: ${p.repairs_still_open}.`,
    `Mean time to repair: ${dur(p.mttr_min)} (previous ${dur(q.mttr_min)}). Median: ${dur(p.median_ttr_min)}.`,
    `RMAs opened: ${p.rmas_opened}. Part delivery on time: ${f(p.rma_on_time_pct, "%")} (previous ${f(q.rma_on_time_pct, "%")}). Average part delivery: ${dur(p.avg_part_delivery_min)}.`,
    `Repairs with at least one SLA breach: ${p.repairs_with_sla_breach} of ${p.repairs_opened}.`,
  ];
  if (r.by_part.length) lines.push(`Repairs by part: ${r.by_part.map((x) => `${x.part.toUpperCase()} ${x.repairs} (${x.share_pct}%)`).join(", ")}.`);
  for (const s of r.sla) lines.push(`${s.label} SLA (${s.owner}): ${s.breaches} breaches in ${s.in_scope} repairs.`);
  for (const v of r.vendors.filter((x) => x.repairs > 0)) {
    lines.push(
      `Vendor ${v.vendor}: ${v.repairs} repairs on ${v.fleet_devices} devices, ${v.rmas} RMAs, ${v.rmas_on_time} on time and ${v.rmas_late} late (${f(v.on_time_pct, "%")}), average part delivery ${dur(v.avg_part_delivery_min)}, rating ${v.rating}.`,
    );
  }
  return lines.join("\n");
}

/** Every number in a text, normalised (thousands separators removed). */
export function numbersIn(text: string): number[] {
  return (text.match(/\d+(?:,\d{3})*(?:\.\d+)?/g) ?? []).map((n) => Number(n.replace(/,/g, "")));
}

/** Numbers in the summary that are not in the facts. An empty list means the summary only restates facts. */
export function ungroundedNumbers(summary: string, facts: string): number[] {
  const allowed = new Set(numbersIn(facts));
  return [...new Set(numbersIn(summary).filter((n) => !allowed.has(n)))];
}

/** Plain-language summary written in code, used when the LLM is unavailable or fails the number check. */
export function templateSummary(r: Report): string {
  const p = r.period;
  const q = r.previous;
  const parts: string[] = [];
  if (p.repairs_opened === 0) {
    parts.push(`No repairs were opened in this period (${r.range.label}), and availability was ${f(p.availability_pct, "%")}.`);
  } else {
    const top = r.by_part[0];
    parts.push(
      `${p.repairs_opened} repairs were opened in this period (previous period: ${q.repairs_opened}), ${p.repairs_resolved} were resolved, and ${p.repairs_still_open} are still open. ` +
        `Availability was ${f(p.availability_pct, "%")} (${signed(p.availability_pct, q.availability_pct, " points")} versus the previous period), with ${p.downtime_device_hours} device-hours out of service. ` +
        `Mean time to repair was ${dur(p.mttr_min)} (previous: ${dur(q.mttr_min)}). ${top.part.toUpperCase()} was the most common failed part with ${top.repairs} repairs.`,
    );
    if (p.rmas_opened > 0) {
      parts.push(`Of ${p.rmas_opened} RMAs, part delivery was on time ${f(p.rma_on_time_pct, "%")} of the time that the outcome is known.`);
    }
    const flagged = r.vendors
      .filter((v) => v.rating === "poor" || v.rating === "watch")
      .sort((a, b) => (a.on_time_pct ?? 100) - (b.on_time_pct ?? 100));
    if (flagged.length) {
      const list = flagged.slice(0, 3).map((v) => `${v.vendor} (${v.rmas_late} of ${v.rmas_decided} RMA parts late, ${f(v.on_time_pct, "%")} on time)`);
      parts.push(`Vendors needing attention on part delivery: ${list.join("; ")}.`);
    } else if (p.rmas_opened > 0) {
      parts.push("No vendor needs attention on part delivery this period.");
    }
  }
  return parts.join(" ");
}

const cell = (s: string | number) => String(s).replace(/\|/g, "/");

/** The whole report as Markdown, for the Copy button. */
export function reportMarkdown(r: Report, summary: string): string {
  const p = r.period;
  const q = r.previous;
  const L: string[] = [];
  L.push(`# ${r.site} ${r.range.kind === "weekly" ? "weekly business review" : "ad-hoc report"}`, "", `Period: ${r.range.label}. Generated ${new Date(r.generated_at).toISOString().replace(/\.\d+Z$/, "Z")}.`, "", "## Summary", "", summary, "");
  L.push("## Key numbers", "", "| Measure | This period | Previous |", "|---|---|---|");
  L.push(`| Availability | ${f(p.availability_pct, "%")} | ${f(q.availability_pct, "%")} |`);
  L.push(`| Repairs opened | ${p.repairs_opened} | ${q.repairs_opened} |`);
  L.push(`| Repairs resolved | ${p.repairs_resolved} | ${q.repairs_resolved} |`);
  L.push(`| Mean time to repair | ${dur(p.mttr_min)} | ${dur(q.mttr_min)} |`);
  L.push(`| Part delivery on time | ${f(p.rma_on_time_pct, "%")} | ${f(q.rma_on_time_pct, "%")} |`);
  L.push(`| Repairs with an SLA breach | ${p.repairs_with_sla_breach} | ${q.repairs_with_sla_breach} |`, "");
  L.push("## Repairs by part", "");
  if (r.by_part.length) {
    L.push("| Part | Repairs | Share | RMA | Spare | MTTR |", "|---|---|---|---|---|---|");
    for (const x of r.by_part) L.push(`| ${x.part.toUpperCase()} | ${x.repairs} | ${x.share_pct}% | ${x.rma} | ${x.spare} | ${dur(x.mttr_min)} |`);
  } else L.push("No repairs in this period.");
  L.push("", "## SLA performance", "", "| SLA | Owner | Repairs | Breaches | Breach rate |", "|---|---|---|---|---|");
  for (const s of r.sla) L.push(`| ${s.label} | ${s.owner} | ${s.in_scope} | ${s.breaches} | ${f(s.breach_pct, "%")} |`);
  L.push("", "## Vendor scorecard", "", "| Vendor | Repairs | Per 100 devices | RMAs | On time | Late | On-time rate | Avg part delivery | MTTR | Rating |", "|---|---|---|---|---|---|---|---|---|---|");
  for (const v of r.vendors) {
    L.push(`| ${cell(v.vendor)} | ${v.repairs} | ${f(v.repairs_per_100_devices)} | ${v.rmas} | ${v.rmas_on_time} | ${v.rmas_late} | ${f(v.on_time_pct, "%")} | ${dur(v.avg_part_delivery_min)} | ${dur(v.mttr_min)} | ${v.rating} |`);
  }
  L.push("", "## Repairs in this period", "");
  if (r.repairs.length) {
    L.push("| Repair | Device | Part | Vendor | Path | Status | Time to repair | SLA breaches |", "|---|---|---|---|---|---|---|---|");
    for (const x of r.repairs) {
      L.push(`| ${x.id} | ${cell(x.hostname)} | ${x.part.toUpperCase()} | ${cell(x.vendor)} | ${x.path ?? "n/a"} | ${x.stage.replace(/_/g, " ")} | ${dur(x.time_to_repair_min)} | ${x.breached.map((s) => SLA_SHORT[s]).join(", ") || "none"} |`);
    }
    if (r.repairs_truncated) L.push("", `${r.repairs_truncated} more repairs not shown.`);
  } else L.push("No repairs in this period.");
  L.push("", "## How the numbers are calculated", "", ...r.method.map((m) => `- ${m}`), "");
  return L.join("\n");
}

// ---------- Spreadsheet export (CSV for download, TSV for pasting into Google Sheets) ----------

export const EXPORT_SECTIONS = ["all", "summary", "parts", "sla", "vendors", "repairs"] as const;
export type ExportSection = (typeof EXPORT_SECTIONS)[number];
export type Cell = string | number | null;

export function isExportSection(x: unknown): x is ExportSection {
  return typeof x === "string" && (EXPORT_SECTIONS as readonly string[]).includes(x);
}

const SECTION_TITLES: Record<Exclude<ExportSection, "all">, string> = {
  summary: "Key numbers",
  parts: "Repairs by part",
  sla: "SLA performance",
  vendors: "Vendor scorecard",
  repairs: "Repairs in this period",
};

const isoTime = (ts: number | null) => (ts == null ? null : new Date(ts).toISOString().replace(/\.\d+Z$/, "Z"));

/** One section as rows: a header row, then data. Numbers stay numbers (minutes, percent) so a spreadsheet can calculate with them. */
function sectionTable(r: Report, section: Exclude<ExportSection, "all">): Cell[][] {
  const p = r.period;
  const q = r.previous;
  switch (section) {
    case "summary":
      return [
        ["Measure", "This period", "Previous period"],
        ["Availability (%)", p.availability_pct, q.availability_pct],
        ["Device-hours out of service", p.downtime_device_hours, q.downtime_device_hours],
        ["Repairs opened", p.repairs_opened, q.repairs_opened],
        ["Repairs resolved", p.repairs_resolved, q.repairs_resolved],
        ["Repairs escalated to vendor engineering", p.repairs_escalated, q.repairs_escalated],
        ["Repairs still open", p.repairs_still_open, q.repairs_still_open],
        ["Mean time to repair (min)", p.mttr_min, q.mttr_min],
        ["Median time to repair (min)", p.median_ttr_min, q.median_ttr_min],
        ["RMAs opened", p.rmas_opened, q.rmas_opened],
        ["Part delivery on time (%)", p.rma_on_time_pct, q.rma_on_time_pct],
        ["Average part delivery (min)", p.avg_part_delivery_min, q.avg_part_delivery_min],
        ["Repairs with an SLA breach", p.repairs_with_sla_breach, q.repairs_with_sla_breach],
      ];
    case "parts":
      return [
        ["Part", "Repairs", "Share (%)", "RMA", "Spare", "MTTR (min)"],
        ...r.by_part.map((x): Cell[] => [x.part.toUpperCase(), x.repairs, x.share_pct, x.rma, x.spare, x.mttr_min]),
      ];
    case "sla":
      return [
        ["SLA", "Owner", "Repairs reaching it", "Breaches", "Breach rate (%)"],
        ...r.sla.map((x): Cell[] => [x.label, x.owner, x.in_scope, x.breaches, x.breach_pct]),
      ];
    case "vendors":
      return [
        ["Vendor", "Fleet devices", "Repairs", "Repairs per 100 devices", "RMAs", "RMAs on time", "RMAs late", "RMAs waiting", "On-time rate (%)", "Avg part delivery (min)", "MTTR (min)", "Escalated", "Repairs with SLA breach", "Rating"],
        ...r.vendors.map((v): Cell[] => [v.vendor, v.fleet_devices, v.repairs, v.repairs_per_100_devices, v.rmas, v.rmas_on_time, v.rmas_late, v.rmas_waiting, v.on_time_pct, v.avg_part_delivery_min, v.mttr_min, v.escalated, v.repairs_with_sla_breach, v.rating]),
      ];
    case "repairs":
      return [
        ["Repair", "Device", "Part", "Vendor", "Path", "RMA number", "Status", "Opened (UTC)", "Closed (UTC)", "Time to repair (min)", "SLA breaches"],
        ...r.repairs.map((x): Cell[] => [x.id, x.hostname, x.part.toUpperCase(), x.vendor, x.path, x.rma_number, x.stage.replace(/_/g, " "), isoTime(x.opened_at), isoTime(x.closed_at), x.time_to_repair_min, x.breached.map((b) => SLA_SHORT[b]).join("; ") || null]),
      ];
  }
}

/** The rows of one section, or of the whole report ("all": a title block, then each section under its own title). */
export function reportTable(r: Report, section: ExportSection): Cell[][] {
  if (section !== "all") return sectionTable(r, section);
  const rows: Cell[][] = [
    [`${r.site} ${r.range.kind === "weekly" ? "weekly business review" : "ad-hoc report"}`],
    ["Period", r.range.label],
    ["Previous period", `${iso(r.previous_range.from)} to ${iso(r.previous_range.to)} (UTC)`],
    ["Generated (UTC)", isoTime(r.generated_at)],
  ];
  for (const key of ["summary", "parts", "sla", "vendors", "repairs"] as const) {
    rows.push([], [SECTION_TITLES[key]], ...sectionTable(r, key));
  }
  if (r.repairs_truncated) rows.push([], [`${r.repairs_truncated} more repairs not listed`]);
  return rows;
}

/**
 * Text that starts with = + - @ (or a tab or return) is read as a formula by Excel and Google Sheets, and
 * device names come from a DCIM import, so such text gets a leading apostrophe. Numbers are never touched.
 */
function safeText(s: string): string {
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

/** RFC 4180 CSV (comma separated, CRLF line ends), or TSV for pasting into Google Sheets. */
export function toDelimited(rows: Cell[][], format: "csv" | "tsv"): string {
  const cellText = (c: Cell): string => {
    if (c == null) return "";
    if (typeof c === "number") return String(c);
    const t = safeText(c);
    if (format === "tsv") return t.replace(/[\t\r\n]+/g, " ");
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const sep = format === "csv" ? "," : "\t";
  return rows.map((row) => row.map(cellText).join(sep)).join(format === "csv" ? "\r\n" : "\n") + (format === "csv" ? "\r\n" : "\n");
}

/** File name for a download, for example SEA04-weekly-report-2026-12-11.csv. */
export function exportFileName(r: Report, section: ExportSection, ext: "csv" | "tsv"): string {
  const when = r.range.kind === "weekly" ? iso(r.range.to) : `${iso(r.range.from)}-to-${iso(r.range.to - 1)}`;
  const kind = r.range.kind === "weekly" ? "weekly-report" : "report";
  return `${r.site}-${kind}-${when}${section === "all" ? "" : `-${section}`}.${ext}`;
}
