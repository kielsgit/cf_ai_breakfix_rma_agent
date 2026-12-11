// Deterministic logic. Every number the agent reports is computed here, never by the LLM.
// No Cloudflare imports, so this file is unit tested directly with Vitest.

export const PART_TYPES = ["psu", "dimm", "nvme", "fan", "nic", "optic", "gpu", "motherboard"] as const;
export type PartType = (typeof PART_TYPES)[number];

export type AssetStatus = "in_service" | "degraded" | "in_repair" | "down";

/** Device classes, from the DCIM "Class" field. Passive items (patch panels) can't fail or be repaired. */
export const DEVICE_KINDS = ["gpu", "compute", "storage", "network", "management", "passive"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export const KIND_LABELS: Record<DeviceKind, string> = {
  gpu: "GPU server",
  compute: "CPU server",
  storage: "Storage server",
  network: "Network switch",
  management: "Management device",
  passive: "Passive device",
};

/** A device record, mapped from the DCIM export (see src/dcim.ts). */
export interface Asset {
  serial: string;
  hostname: string; // empty for passive devices, which have none
  kind: DeviceKind;
  name: string; // the DCIM "Name" field
  ip: string | null; // management IP address
  rack: number;
  row: string; // the DCIM Row of the cabinet, empty if not given
  u: number;
  height: number;
  model: string;
  vendor: string;
  status: AssetStatus;
  warranty_end: string; // YYYY-MM-DD
}

export type RepairStage =
  | "verifying"
  | "awaiting_part"
  | "awaiting_replacement"
  | "awaiting_validation"
  | "resolved"
  | "escalated"
  | "cancelled";

export const OPEN_STAGES: RepairStage[] = ["verifying", "awaiting_part", "awaiting_replacement", "awaiting_validation"];

export interface Repair {
  id: string; // display id, e.g. R-0004
  workflow_id: string;
  serial: string;
  hostname: string;
  symptom: string;
  part: PartType;
  stage: RepairStage;
  path: "spare" | "rma" | null;
  rma_number: string | null;
  rma_opened_at: number | null; // epoch ms
  part_received_at: number | null; // epoch ms, when the RMA part arrived on site
  sla_breached: number; // 1 if any stage missed its SLA
  breached_stages: string; // comma-separated SLA stages that were breached
  stage_started_at: number | null; // epoch ms, when the current stage began
  stage_sla_minutes: number | null; // SLA target captured when the current stage began
  warned_stage_at: number | null; // stage_started_at of the stage that already got its 75% warning
  attempts: number;
  opened_at: number; // epoch ms
  closed_at: number | null; // epoch ms
}

// ---------- SLA targets per waiting stage ----------

export const SLA_STAGES = ["awaiting_part", "awaiting_replacement", "awaiting_validation"] as const;
export type SlaStage = (typeof SLA_STAGES)[number];
export type SlaTargets = Record<SlaStage, number>;

export const SLA_LABELS: Record<SlaStage, string> = {
  awaiting_part: "Vendor RMA part delivery",
  awaiting_replacement: "On-site part replacement",
  awaiting_validation: "Validation (burn-in and health checks)",
};

/** Short names used in countdowns and escalation messages. */
export const SLA_SHORT: Record<SlaStage, string> = {
  awaiting_part: "Part delivery",
  awaiting_replacement: "Replacement",
  awaiting_validation: "Validation",
};

export const SLA_MIN_MINUTES = 1;
export const SLA_MAX_MINUTES = 10_080; // 7 days

/** Demo defaults: short so a breach and its escalation show up during a demo. */
export function defaultSlaTargets(partMinutes: number): SlaTargets {
  return { awaiting_part: partMinutes, awaiting_replacement: 10, awaiting_validation: 10 };
}

export function isSlaStage(x: unknown): x is SlaStage {
  return typeof x === "string" && (SLA_STAGES as readonly string[]).includes(x);
}

/** Accepts a whole number of minutes from 1 to 7 days. Returns null for anything else. */
export function validSlaMinutes(x: unknown): number | null {
  const n = typeof x === "string" && x.trim() !== "" ? Number(x) : x;
  if (typeof n !== "number" || !Number.isInteger(n)) return null;
  return n >= SLA_MIN_MINUTES && n <= SLA_MAX_MINUTES ? n : null;
}

export function breachedStages(repair: Pick<Repair, "breached_stages">): SlaStage[] {
  return (repair.breached_stages ?? "").split(",").filter(isSlaStage);
}

// The workflow events an engineer can send, and the stage that waits for each one.
export const STEP_EVENTS = {
  part_received: "awaiting_part",
  part_replaced: "awaiting_replacement",
  validation_passed: "awaiting_validation",
  validation_failed: "awaiting_validation",
} as const satisfies Record<string, RepairStage>;
export type StepEvent = keyof typeof STEP_EVENTS;

export function isStepEvent(x: unknown): x is StepEvent {
  return typeof x === "string" && x in STEP_EVENTS;
}

export function isPartType(x: unknown): x is PartType {
  return typeof x === "string" && (PART_TYPES as readonly string[]).includes(x);
}

// ---------- Matching what the engineer said to a real asset ----------

export interface AssetRef {
  serial?: string | null;
  hostname?: string | null;
  name?: string | null;
  ip?: string | null;
  rack?: number | null;
  u?: number | null;
}

/** Finds the asset by serial, hostname, DCIM Name, or IP, then by rack and U position (inside the asset's height). */
export function findAsset(assets: Asset[], ref: AssetRef): Asset | null {
  if (ref.serial) {
    const s = ref.serial.trim().toUpperCase();
    const hit = assets.find((a) => a.serial.toUpperCase() === s);
    if (hit) return hit;
  }
  if (ref.hostname) {
    const h = ref.hostname.trim().toLowerCase();
    const hit = assets.find((a) => a.hostname.toLowerCase() === h);
    if (hit) return hit;
  }
  if (ref.name) {
    const n = ref.name.trim().toUpperCase();
    const hit = assets.find((a) => a.name?.toUpperCase() === n);
    if (hit) return hit;
  }
  if (ref.ip) {
    const hit = assets.find((a) => a.ip === ref.ip!.trim());
    if (hit) return hit;
  }
  if (ref.rack != null && ref.u != null) {
    const hit = assets.find((a) => a.rack === ref.rack && ref.u! >= a.u && ref.u! < a.u + a.height);
    if (hit) return hit;
  }
  return null;
}

/** Pulls an asset reference out of free text, used when the LLM is unavailable. */
export function parseAssetRef(text: string): AssetRef {
  const ref: AssetRef = {};
  const host = text.match(/\b([a-z]{3}\d{2}-r\d{1,3}-(?:u\d{1,2}|[a-z]+\d{1,2}))\b/i);
  if (host) ref.hostname = host[1].toLowerCase();
  const serial = text.match(/\b(SN-[A-Z0-9]{6,})\b/i);
  if (serial) ref.serial = serial[1].toUpperCase();
  const name = text.match(/\b([A-Z]{3}\d{2}-R\d{1,3}-[A-Z]+\d{1,2})\b/i);
  if (name) ref.name = name[1].toUpperCase();
  const ip = text.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
  if (ip) ref.ip = ip[1];
  // "rack 12", "rack #12", or a cabinet like SEA04-R12. A bare "R760" is a server model, not a rack.
  const rack = text.match(/\brack\s*#?\s*(\d{1,3})\b/i) ?? text.match(/\b[a-z]{3}\d{2}-r(\d{1,3})\b/i);
  const u = text.match(/\bu\s*-?\s*(\d{1,2})\b/i);
  if (rack) ref.rack = Number(rack[1]);
  if (u) ref.u = Number(u[1]);
  return ref;
}

const PART_KEYWORDS: [PartType, RegExp][] = [
  ["psu", /\b(psu\d?|power supply)\b/i],
  ["dimm", /\b(dimm|memory|ram|ecc)\b/i],
  ["nvme", /\b(nvme|ssd|drive|disk)\b/i],
  ["gpu", /\b(gpu|xid|nvlink|h100|a100)\b/i],
  ["optic", /\b(optic|transceiver|sfp|qsfp|light levels?)\b/i],
  ["nic", /\b(nic|network card|link down|link flap)\b/i],
  ["fan", /\b(fan|overheat|thermal)\b/i],
  ["motherboard", /\b(motherboard|mainboard|system board)\b/i],
];

/** Keyword fallback for the failed part when the LLM is unavailable. */
export function guessPart(text: string): PartType | null {
  for (const [part, re] of PART_KEYWORDS) if (re.test(text)) return part;
  return null;
}

// ---------- Reading an engineer's update ----------

const QUESTION = /\?\s*$|^\s*(did|does|do|has|have|is|are|was|were|when|will|can|could|should|how|what|why|who|where)\b/i;
// "not yet", "hasn't", "still waiting": the step has NOT happened.
const NEGATED = /\b(not|never|hasn'?t|haven'?t|isn'?t|aren'?t|wasn'?t|weren'?t|didn'?t|don'?t|yet to|still (waiting|awaiting|pending)|waiting (on|for)|awaiting|pending)\b/i;
// "ETA", "will", "should", "once", "if": the step is expected or conditional, not done.
const FUTURE = /\b(to be (replaced|swapped|installed|delivered|received)|needs? (a |the )?(replac|swap)\w*|eta|will|going to|gonna|expect(ed|ing|s)?|should|supposed to|scheduled|tomorrow|tonight|once|when|if|until|as soon as|by (mon|tue|wed|thu|fri|sat|sun)\w*|in \d+ ?(h|hr|hrs|hours?|days?|min|minutes?))\b/i;

const FAILED = /\b(fail(ed)? validation|validation fail(ed|s)?|failed (the )?(test|tests|burn-?in)|still (failing|down|broken)|did(n'?t| not) pass|not passing)\b/i;
const PASSED = /\b(validat(ed|ion (passed|ok|complete))|passed|healthy|back in service|burn-?in (passed|ok|complete))\b/i;
const REPLACED = /\b(replaced|swapped|installed|changed out)\b/i;
const RECEIVED = /\b(arrived|received|delivered|showed up|dropped off|in hand)\b|\b(part|rma|replacement|package|box|shipment)\b[^.]*\b(on[- ]?site|here)\b/i;

/** Whether a message is asking something, by a trailing "?" or by how it starts ("what is", "has the part"). */
export const looksLikeQuestion = (text: string) => QUESTION.test(text.trim());

/**
 * The repair step an engineer's message says has HAPPENED, or null. A step moves a repair forward and cannot be
 * undone, so the words have to say so: "the part arrived" does; "I contacted the supplier", "the ETA is 48
 * hours", "not on site yet", and "did the part arrive?" do not. The model only classifies the message; this decides.
 */
export function assertedStep(text: string): StepEvent | null {
  const t = text.trim();
  if (!t || looksLikeQuestion(t)) return null;
  if (FAILED.test(t) && !FUTURE.test(t)) return "validation_failed";
  if (NEGATED.test(t) || FUTURE.test(t)) return null;
  if (PASSED.test(t)) return "validation_passed";
  if (REPLACED.test(t)) return "part_replaced";
  if (RECEIVED.test(t)) return "part_received";
  return null;
}

/** The open repair a progress note is about: the one named, the one at the named server, or the only one open. */
export function pickRepairForNote(repairs: Repair[], opts: { repairId?: string | null; hostname?: string | null } = {}): Repair | null {
  if (opts.repairId) return repairs.find((r) => r.id.toUpperCase() === opts.repairId!.toUpperCase()) ?? null;
  if (opts.hostname) {
    const at = repairs.filter((r) => r.hostname.toLowerCase() === opts.hostname!.toLowerCase());
    if (at.length === 1) return at[0];
  }
  return repairs.length === 1 ? repairs[0] : null;
}

/** Picks which open repair an engineer's update applies to. Returns null when it is ambiguous. */
export function pickRepairForEvent(repairs: Repair[], event: StepEvent, repairId?: string | null): Repair | null {
  const waiting = repairs.filter((r) => r.stage === STEP_EVENTS[event]);
  if (repairId) return waiting.find((r) => r.id.toUpperCase() === repairId.toUpperCase()) ?? null;
  return waiting.length === 1 ? waiting[0] : null;
}

// ---------- Metrics ----------

/** Percent of assets able to serve traffic. Degraded still serves; in repair or down does not. */
/** Devices that carry traffic or workloads: everything except passive items like patch panels. */
export function activeAssets(assets: Asset[]): Asset[] {
  return assets.filter((a) => a.kind !== "passive");
}

/** Percent of active devices able to serve. Degraded still serves; in repair or down does not. */
export function availabilityPct(assets: Asset[]): number {
  const active = activeAssets(assets);
  if (active.length === 0) return 100;
  const up = active.filter((a) => a.status === "in_service" || a.status === "degraded").length;
  return Math.round((up / active.length) * 10000) / 100;
}

/** Mean time to repair, in minutes, over resolved repairs closed inside the window. */
export function mttrMinutes(repairs: Repair[], now: number, windowDays = 30): number | null {
  const since = now - windowDays * 86_400_000;
  const closed = repairs.filter((r) => r.stage === "resolved" && r.closed_at != null && r.closed_at >= since);
  if (closed.length === 0) return null;
  const total = closed.reduce((sum, r) => sum + (r.closed_at! - r.opened_at), 0);
  return Math.round(total / closed.length / 60_000);
}

export interface SlaState {
  stage: SlaStage;
  minutes: number;
  deadline: number;
  remaining_ms: number;
  breached: boolean;
}

/** SLA for the stage the repair is waiting in, using the target captured when that stage began. */
export function stageSla(repair: Repair, now: number): SlaState | null {
  if (!isSlaStage(repair.stage) || repair.stage_started_at == null || repair.stage_sla_minutes == null) return null;
  const deadline = repair.stage_started_at + repair.stage_sla_minutes * 60_000;
  return {
    stage: repair.stage,
    minutes: repair.stage_sla_minutes,
    deadline,
    remaining_ms: Math.max(0, deadline - now),
    breached: now > deadline || breachedStages(repair).includes(repair.stage),
  };
}

export function inWarranty(asset: Asset, now: number): boolean {
  return Boolean(asset.warranty_end) && Date.parse(asset.warranty_end + "T23:59:59Z") >= now;
}

/** 45 -> "45 min", 240 -> "4 h", 1530 -> "1 d 1 h 30 min". */
export function formatMinutes(min: number | null): string {
  if (min == null) return "n/a";
  if (min < 1) return "under 1 min";
  if (min < 60) return `${min} min`;
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  return [d && `${d} d`, h && `${h} h`, m && `${m} min`].filter(Boolean).join(" ");
}
