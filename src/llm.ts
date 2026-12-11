// Workers AI (Llama 3.3). The model reads what the engineer typed and turns it into a structured intent.
// It never decides repair outcomes or computes metrics; the Durable Object and the Workflow do that.
import { ungroundedNumbers } from "./report";
import { PART_TYPES, assertedStep, guessPart, isPartType, isStepEvent, looksLikeQuestion, parseAssetRef, type PartType, type StepEvent } from "./logic";

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export type IntentKind = "report_failure" | "step_update" | "progress_note" | "status_question" | "other";

export interface Intent {
  intent: IntentKind;
  hostname: string | null;
  rack: number | null;
  u: number | null;
  serial: string | null;
  symptom: string | null;
  suspected_part: PartType | null;
  step_event: StepEvent | null;
  /** A step the model thought the message meant but the words don't say happened. Offered back to the engineer, never acted on. */
  proposed_step: StepEvent | null;
  repair_id: string | null;
  reply: string | null;
  source: "llm" | "fallback";
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

const INTENT_SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["report_failure", "step_update", "progress_note", "status_question", "other"] },
    hostname: { type: ["string", "null"] },
    rack: { type: ["integer", "null"] },
    u: { type: ["integer", "null"] },
    serial: { type: ["string", "null"] },
    symptom: { type: ["string", "null"] },
    suspected_part: { type: ["string", "null"], enum: [...PART_TYPES, null] },
    step_event: {
      type: ["string", "null"],
      enum: ["part_received", "part_replaced", "validation_passed", "validation_failed", null],
    },
    repair_id: { type: ["string", "null"] },
    reply: { type: ["string", "null"] },
  },
  required: ["intent"],
};

function systemPrompt(site: string, openRepairs: string): string {
  return `You are the break-fix assistant for data center site ${site}. On-site engineers report hardware failures and repair progress in chat.
Return ONLY a JSON object that matches the schema. Classify the latest message:
- report_failure: a new hardware problem on a server. Extract hostname (format ${site.toLowerCase()}-r<rack>-u<u>), or rack and U position, or serial (format SN-...). Put the symptom in the engineer's words. Pick suspected_part from: ${PART_TYPES.join(", ")}. Use null when unsure.
- step_update: the engineer says a step HAS HAPPENED on an open repair. step_event is part_received (the RMA part has arrived), part_replaced (the part has been swapped), validation_passed, or validation_failed. Set repair_id (format R-0001) if the engineer names one or only one repair fits.
- progress_note: information about an open repair that does NOT move it to the next step: the vendor or supplier was contacted, an ETA, a tracking number, a delay, "not here yet", or a comment. Contacting the vendor is never part_received. Set repair_id the same way.
- status_question: asks about availability, open repairs, spares, SLAs, MTTR, or a specific repair.
- other: anything else.
A message that names a server and describes a symptom (won't POST, amber light, errors, down, overheating, link flapping) is ALWAYS report_failure, even if it mentions a part. status_question is only for questions about the site or an existing repair.
reply: one short sentence to the engineer, only to ask for missing details (for example, which server). Never invent repair numbers, counts, or statuses.
Examples:
"${site.toLowerCase()}-r12-u18 won't POST, amber light on PSU2" -> {"intent":"report_failure","hostname":"${site.toLowerCase()}-r12-u18","symptom":"won't POST, amber light on PSU2","suspected_part":"psu"}
"rack 11 U6 is throwing ECC errors on DIMM B2" -> {"intent":"report_failure","rack":11,"u":6,"symptom":"throwing ECC errors on DIMM B2","suspected_part":"dimm"}
"the RMA part arrived for R-0004" -> {"intent":"step_update","step_event":"part_received","repair_id":"R-0004"}
"burn-in passed" -> {"intent":"step_update","step_event":"validation_passed"}
"I contacted the supplier about the PSU for R-0004" -> {"intent":"progress_note","repair_id":"R-0004"}
"the ETA for the part is 48 hours" -> {"intent":"progress_note"}
"the part isn't onsite yet" -> {"intent":"progress_note"}
"how many PSU spares do we have?" -> {"intent":"status_question"}
Open repairs right now: ${openRepairs || "none"}.`;
}

function asIntent(raw: Record<string, unknown>): Intent {
  const kind = raw.intent;
  const intent: IntentKind =
    kind === "report_failure" || kind === "step_update" || kind === "progress_note" || kind === "status_question" ? kind : "other";
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    intent,
    hostname: str(raw.hostname)?.toLowerCase() ?? null,
    rack: num(raw.rack),
    u: num(raw.u),
    serial: str(raw.serial)?.toUpperCase() ?? null,
    symptom: str(raw.symptom),
    suspected_part: isPartType(raw.suspected_part) ? raw.suspected_part : null,
    step_event: isStepEvent(raw.step_event) ? raw.step_event : null,
    proposed_step: null,
    repair_id: str(raw.repair_id)?.toUpperCase() ?? null,
    reply: str(raw.reply)?.slice(0, 400) ?? null, // the model's own words are shown to users, so keep them short
    source: "llm",
  };
}

const NOTE_WORDS = /\b(contacted|called|emailed|spoke|chased|followed up|eta|tracking|delayed?|backordered|vendor|supplier|rma)\b/;
const SYMPTOM_WORDS = /\b(post|power|fail(s|ed|ure|ing)?|down|errors?|amber|light|temp\w*|overheat\w*|flap\w*|ecc|fault\w*|dead|offline|won'?t|not working|boot\w*|crash\w*|hang\w*|smoke|burn\w*|noise|beep\w*)\b/;

/** Rule-based parser. Used when Workers AI is unreachable (for example in local dev without login). */
export function fallbackIntent(text: string): Intent {
  const t = text.toLowerCase();
  const ref = parseAssetRef(text);
  const repairId = text.match(/\bR-\d{4}\b/i)?.[0].toUpperCase() ?? null;
  const step_event = assertedStep(text);

  const hasAsset = Boolean(ref.hostname || ref.serial || ref.name || ref.ip || (ref.rack != null && ref.u != null));
  let intent: IntentKind = "other";
  const isQuestion = looksLikeQuestion(text);
  if (step_event) intent = "step_update";
  else if (/\b(availability|status|mttr|open repairs?|spares?|sla|how many|summary)\b/.test(t)) intent = "status_question";
  else if (hasAsset && !isQuestion && NOTE_WORDS.test(t) && !SYMPTOM_WORDS.test(t)) intent = "progress_note"; // "sea04-r03-u6 vendor says ETA 2 days"
  else if (hasAsset) intent = "report_failure";
  else if (isQuestion && (repairId || /\b(vendor|supplier|rma|part|eta|repair|contacted)\b/.test(t))) intent = "status_question";
  // No step happened, but it is about a repair: the vendor was contacted, an ETA, a delay, a tracking number.
  else if (!isQuestion && (repairId || /\b(contacted|called|emailed|spoke|chased|followed up|eta|tracking|delayed?|backordered|vendor|supplier|rma|waiting)\b|\b(not|isn'?t|hasn'?t|haven'?t)\b[^.]*\b(yet|here|on[- ]?site|arrived|received)\b/.test(t))) intent = "progress_note";

  return {
    intent,
    hostname: ref.hostname ?? null,
    rack: ref.rack ?? null,
    u: ref.u ?? null,
    serial: ref.serial ?? null,
    symptom: intent === "report_failure" ? text.trim() : null,
    suspected_part: guessPart(text),
    step_event,
    proposed_step: null,
    repair_id: repairId,
    reply: null,
    source: "fallback",
  };
}

/**
 * Checks the model's answer against deterministic rules before the agent acts on it.
 * If the message names a server, has no repair-step words, and isn't phrased as a question,
 * it is a failure report, whatever the model said. Fields the model missed are filled from the parser.
 */
export function reconcileIntent(llm: Intent, rules: Intent, text: string): Intent {
  const out: Intent = { ...llm };
  const isQuestion = /\?\s*$/.test(text.trim());
  if (rules.intent === "report_failure" && !isQuestion && (llm.intent === "status_question" || llm.intent === "other")) {
    out.intent = "report_failure";
    out.reply = null;
  }
  if (out.intent === "step_update") {
    // The model only classifies. Whether a step has happened is decided by the engineer's words, because a step
    // moves the repair forward and cannot be undone ("I contacted the supplier" is not "the part arrived").
    const asserted = assertedStep(text);
    if (asserted) {
      out.step_event = asserted;
    } else {
      out.proposed_step = out.step_event ?? null;
      out.step_event = null;
      out.intent = "progress_note";
    }
  }
  // A question is never an update, and an update the model called a status question or "other" is still a note.
  if (out.intent === "progress_note" && looksLikeQuestion(text)) out.intent = "status_question";
  out.hostname ??= rules.hostname;
  out.serial ??= rules.serial;
  if (out.rack == null && out.u == null) {
    out.rack = rules.rack;
    out.u = rules.u;
  }
  out.repair_id ??= rules.repair_id;
  if (out.intent === "report_failure") {
    out.symptom ??= text.trim(); // keep the engineer's own words if the model dropped them
    out.suspected_part ??= rules.suspected_part;
  }
  return out;
}

export async function extractIntent(
  ai: Ai,
  site: string,
  history: ChatTurn[],
  text: string,
  openRepairs: string,
): Promise<Intent> {
  try {
    const result = (await ai.run(MODEL, {
      messages: [
        { role: "system", content: systemPrompt(site, openRepairs) },
        ...history.slice(-6),
        { role: "user", content: text },
      ],
      response_format: { type: "json_schema", json_schema: INTENT_SCHEMA },
      temperature: 0,
      max_tokens: 400,
    })) as { response?: unknown };
    const body = result.response;
    const raw = typeof body === "string" ? JSON.parse(body) : body;
    if (raw && typeof raw === "object") {
      return reconcileIntent(asIntent(raw as Record<string, unknown>), fallbackIntent(text), text);
    }
  } catch (err) {
    console.warn("Workers AI intent extraction failed, using fallback parser:", String(err));
  }
  return fallbackIntent(text);
}

/** Answers a status question in plain language, using only facts computed in code. */
export async function answerFromFacts(ai: Ai, question: string, facts: string): Promise<string> {
  try {
    const result = (await ai.run(MODEL, {
      messages: [
        {
          role: "system",
          content:
            "You answer questions from data center engineers. Use ONLY the facts provided. Do not invent or recalculate numbers. Answer in 1-3 short sentences.",
        },
        { role: "user", content: `Facts:\n${facts}\n\nQuestion: ${question}` },
      ],
      temperature: 0.2,
      max_tokens: 200,
    })) as { response?: unknown };
    if (typeof result.response === "string" && result.response.trim()) return result.response.trim().slice(0, 800);
  } catch (err) {
    console.warn("Workers AI answer failed, returning facts directly:", String(err));
  }
  return facts;
}

/**
 * Writes the summary at the top of a report. The model gets only the facts computed in code, and its
 * answer is rejected if it contains any number that isn't in those facts. When the model is unavailable
 * or fails that check, the summary written in code (`templateSummary`) is used instead.
 */
export async function writeReportSummary(
  ai: Ai,
  facts: string,
  fallback: string,
): Promise<{ text: string; source: "llm" | "template" }> {
  try {
    const result = (await ai.run(MODEL, {
      messages: [
        {
          role: "system",
          content:
            "You write the summary at the top of a weekly business review for a data center operations leader. " +
            "Use ONLY the facts provided. Copy every number exactly as written in the facts: do not round, convert units, add, subtract, or estimate. " +
            "Do not mention a number that is not in the facts. Do not guess causes. " +
            "Write one paragraph of 4 to 6 plain sentences, no lists, no headings, no markdown. " +
            "Cover availability and how it changed, repair volume and time to repair, the most common failed part, SLA and vendor performance, and name any vendor rated poor or watch. " +
            "End with one sentence on what to follow up on, based only on the facts.",
        },
        { role: "user", content: `Facts:\n${facts}` },
      ],
      temperature: 0.2,
      max_tokens: 450,
    })) as { response?: unknown };
    const text = typeof result.response === "string" ? result.response.trim() : "";
    if (text) {
      const invented = ungroundedNumbers(text, facts);
      if (invented.length === 0) return { text: text.slice(0, 2500), source: "llm" };
      console.warn("Report summary rejected, it contained numbers not in the facts:", invented.join(", "));
    }
  } catch (err) {
    console.warn("Workers AI report summary failed, using the template summary:", String(err));
  }
  return { text: fallback, source: "template" };
}
