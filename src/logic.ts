// Deterministic logic. Every number the agent reports is computed here, never by the LLM.
// No Cloudflare imports, so this file is unit tested directly with Vitest.

export const PART_TYPES = ["psu", "dimm", "nvme", "fan", "nic", "optic", "gpu", "motherboard"] as const;
export type PartType = (typeof PART_TYPES)[number];

export type AssetStatus = "in_service" | "degraded" | "in_repair" | "down";

export interface Asset {
  serial: string;
  hostname: string;
  rack: number;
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
  sla_breached: number; // 0 or 1
  attempts: number;
  opened_at: number; // epoch ms
  closed_at: number | null; // epoch ms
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
  rack?: number | null;
  u?: number | null;
}

/** Finds the asset by serial, then hostname, then rack and U position (inside the asset's height). */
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
  if (ref.rack != null && ref.u != null) {
    const hit = assets.find((a) => a.rack === ref.rack && ref.u! >= a.u && ref.u! < a.u + a.height);
    if (hit) return hit;
  }
  return null;
}

/** Pulls an asset reference out of free text, used when the LLM is unavailable. */
export function parseAssetRef(text: string): AssetRef {
  const ref: AssetRef = {};
  const host = text.match(/\b([a-z]{3}\d{2}-r\d{1,3}-u\d{1,2})\b/i);
  if (host) ref.hostname = host[1].toLowerCase();
  const serial = text.match(/\b(SN-[A-Z0-9]{6,})\b/i);
  if (serial) ref.serial = serial[1].toUpperCase();
  const rack = text.match(/\b(?:rack|r)\s*-?\s*(\d{1,3})\b/i);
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

/** Picks which open repair an engineer's update applies to. Returns null when it is ambiguous. */
export function pickRepairForEvent(repairs: Repair[], event: StepEvent, repairId?: string | null): Repair | null {
  const waiting = repairs.filter((r) => r.stage === STEP_EVENTS[event]);
  if (repairId) return waiting.find((r) => r.id.toUpperCase() === repairId.toUpperCase()) ?? null;
  return waiting.length === 1 ? waiting[0] : null;
}

// ---------- Metrics ----------

/** Percent of assets able to serve traffic. Degraded still serves; in repair or down does not. */
export function availabilityPct(assets: Asset[]): number {
  if (assets.length === 0) return 100;
  const up = assets.filter((a) => a.status === "in_service" || a.status === "degraded").length;
  return Math.round((up / assets.length) * 10000) / 100;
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
  deadline: number;
  remaining_ms: number;
  breached: boolean;
}

/** Vendor SLA for an RMA part, counted from when the RMA was opened. */
export function rmaSla(repair: Repair, slaMinutes: number, now: number): SlaState | null {
  if (repair.path !== "rma" || repair.rma_opened_at == null) return null;
  const deadline = repair.rma_opened_at + slaMinutes * 60_000;
  const done = repair.stage !== "awaiting_part";
  return {
    deadline,
    remaining_ms: done ? 0 : Math.max(0, deadline - now),
    breached: repair.sla_breached === 1 || (!done && now > deadline),
  };
}

export function inWarranty(asset: Asset, now: number): boolean {
  return Date.parse(asset.warranty_end + "T23:59:59Z") >= now;
}

export function formatMinutes(min: number | null): string {
  if (min == null) return "n/a";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}
