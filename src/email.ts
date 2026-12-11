// Email for reports: addresses, the message bodies, and the transport. The bodies and checks are pure
// functions (unit tested); `sendMail` is the only part that talks to Cloudflare.
import { formatMinutes, type PartType } from "./logic";
import { reportMarkdown, type Report } from "./report";

/** The Cloudflare Email Service binding (`send_email` in wrangler.jsonc). Declared here because it is optional. */
export interface MailBinding {
  send(message: {
    to: string;
    from: { email: string; name: string };
    subject: string;
    text: string;
    html: string;
  }): Promise<{ messageId?: string }>;
}

/** The Worker's environment, with the optional email settings. */
export type MailEnv = Env & {
  EMAIL?: MailBinding;
  EMAIL_FROM?: string; // a sender on a domain onboarded to Cloudflare Email Service
  ADMIN_TOKEN?: string;
  PUBLIC_API_URL?: string; // the Worker's public address, used in confirm and unsubscribe links
  APP_URL?: string; // the chat UI's address, linked from reports
};

export const SENDER_NAME = "Break-Fix & RMA Agent";

// ---------- Addresses ----------

export const MAX_EMAIL_LENGTH = 254;

/** Lower-cased, trimmed address, or null if it isn't a plain single address (no names, lists, or control characters). */
export function normalizeEmail(x: unknown): string | null {
  if (typeof x !== "string") return null;
  const e = x.trim().toLowerCase();
  if (e.length < 5 || e.length > MAX_EMAIL_LENGTH) return null;
  if (!/^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]+$/.test(e)) return null;
  const [local, domain] = e.split("@");
  if (local.length > 64 || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return null;
  return e;
}

// ---------- Messages ----------

export interface Message {
  subject: string;
  text: string;
  html: string;
}

export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const iso = (ts: number) => new Date(ts).toISOString().slice(0, 10);
const dur = (m: number | null) => (m == null ? "n/a" : m < 1 ? "under 1 min" : formatMinutes(m));
const pct = (v: number | null) => (v == null ? "n/a" : `${v}%`);

const TH = "text-align:left;padding:6px 8px;border-bottom:1px solid #e4e7ec;color:#667085;font-weight:600;white-space:nowrap";
const TD = "padding:6px 8px;border-bottom:1px solid #e4e7ec";
const RATING_STYLE: Record<string, string> = {
  good: "background:#ecfdf3;color:#027a48",
  watch: "background:#fffaeb;color:#b54708",
  poor: "background:#fef3f2;color:#b42318",
  "n/a": "background:#f2f4f7;color:#344054",
};

function table(head: string[], rows: string[][]): string {
  return (
    `<table style="border-collapse:collapse;width:100%;font-size:13px"><tr>${head.map((h) => `<th style="${TH}">${esc(h)}</th>`).join("")}</tr>` +
    rows.map((r) => `<tr>${r.map((c) => `<td style="${TD}">${c}</td>`).join("")}</tr>`).join("") +
    `</table>`
  );
}

/**
 * A link that opens this site's dashboard and runs the same report in the browser (the UI reads `site`, `report_from`
 * and `report_to`). The end day is the last day the report covers. Null when no app address is configured.
 */
export function reportLink(appUrl: string | null | undefined, r: Report): string | null {
  if (!appUrl) return null;
  let u: URL;
  try { u = new URL(appUrl); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  u.searchParams.set("site", r.site);
  u.searchParams.set("report_from", iso(r.range.from));
  u.searchParams.set("report_to", iso(Math.max(r.range.from, r.range.to - 1)));
  return u.toString();
}

export interface ReportEmailOptions {
  recipient: string;
  unsubscribeUrl: string;
  appUrl?: string | null;
  summarySource: "llm" | "template";
}

/** The weekly report as an email: a subject, plain text, and HTML. Everything from the data is escaped. */
export function reportEmail(r: Report, summary: string, opts: ReportEmailOptions): Message {
  const p = r.period;
  const q = r.previous;
  const subject = `${r.site} weekly business review: ${iso(r.range.from)} to ${iso(r.range.to)}`;
  const link = reportLink(opts.appUrl, r);
  const footerText =
    `\n---\nSent to ${opts.recipient} because this address is on the weekly report list for ${r.site}.\n` +
    (opts.appUrl ? `Live dashboard: ${opts.appUrl}\n` : "") +
    `Unsubscribe: ${opts.unsubscribeUrl}\n`;

  const key = table(
    ["Measure", "This period", "Previous"],
    [
      ["Availability", pct(p.availability_pct), pct(q.availability_pct)],
      ["Repairs opened", String(p.repairs_opened), String(q.repairs_opened)],
      ["Repairs resolved", String(p.repairs_resolved), String(q.repairs_resolved)],
      ["Mean time to repair", dur(p.mttr_min), dur(q.mttr_min)],
      ["Part delivery on time", pct(p.rma_on_time_pct), pct(q.rma_on_time_pct)],
      ["Repairs with an SLA breach", String(p.repairs_with_sla_breach), String(q.repairs_with_sla_breach)],
    ].map((row) => row.map(esc)),
  );
  const vendors = r.vendors.filter((v) => v.repairs > 0);
  const vendorTable = vendors.length
    ? table(
        ["Vendor", "Repairs", "RMAs", "On time", "Late", "On-time rate", "Avg part delivery", "Rating"],
        vendors.map((v) => [
          `<b>${esc(v.vendor)}</b>`, String(v.repairs), String(v.rmas), String(v.rmas_on_time), String(v.rmas_late),
          esc(pct(v.on_time_pct)), esc(dur(v.avg_part_delivery_min)),
          `<span style="${RATING_STYLE[v.rating]};padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600">${esc(v.rating === "n/a" ? "no data" : v.rating)}</span>`,
        ]),
      )
    : `<p style="color:#667085">No repairs in this period.</p>`;
  const parts = r.by_part.length
    ? table(
        ["Part", "Repairs", "Share", "RMA", "Spare", "MTTR"],
        r.by_part.map((x) => [esc(x.part.toUpperCase() as PartType), String(x.repairs), esc(`${x.share_pct}%`), String(x.rma), String(x.spare), esc(dur(x.mttr_min))]),
      )
    : "";
  const sla = table(
    ["SLA", "Owner", "Repairs reaching it", "Breaches", "Breach rate"],
    r.sla.map((s) => [esc(s.label), esc(s.owner), String(s.in_scope), String(s.breaches), esc(pct(s.breach_pct))]),
  );
  const h = (t: string) => `<h3 style="font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#667085;margin:22px 0 6px">${esc(t)}</h3>`;
  const html =
    `<div style="font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d2433;max-width:680px;margin:0 auto;padding:16px">` +
    `<h2 style="margin:0 0 2px">${esc(r.site)} weekly business review</h2>` +
    `<div style="color:#667085;font-size:12px">${esc(r.range.label)}</div>` +
    (link ? `<p style="margin:14px 0 4px"><a href="${esc(link)}" style="display:inline-block;background:#f6821f;color:#fff;text-decoration:none;font-weight:600;font-size:13px;padding:8px 14px;border-radius:6px">View this report online</a></p>` : "") +
    `<p style="line-height:1.5;margin:14px 0 4px">${esc(summary)}</p>` +
    `<p style="color:#667085;font-size:11px;margin:0 0 6px">${esc(opts.summarySource === "llm" ? "Summary written by Workers AI from the figures below; every number in it was checked against them." : "Summary written in code from the figures below.")}</p>` +
    `${h("Key numbers")}${key}${h("Vendor scorecard")}${vendorTable}${parts ? h("Repairs by part") + parts : ""}${h("SLA performance")}${sla}` +
    `<p style="color:#667085;font-size:12px;margin-top:22px;border-top:1px solid #e4e7ec;padding-top:10px">` +
    `Sent to ${esc(opts.recipient)} because this address is on the weekly report list for ${esc(r.site)}.` +
    (opts.appUrl ? ` <a href="${esc(opts.appUrl)}">Open the live dashboard</a>.` : "") +
    ` <a href="${esc(opts.unsubscribeUrl)}">Unsubscribe</a>.</p></div>`;

  return { subject, text: (link ? `View this report online: ${link}\n\n` : "") + reportMarkdown(r, summary) + footerText, html };
}

/**
 * The email that asks a person to confirm before anything is sent to them. A weekly schedule gets its own wording;
 * a one-off copy (no schedule) asks only to confirm the address for report emails, and says no schedule is set up.
 */
export function confirmationEmail(opts: { site: string; recipient: string; confirmUrl: string; what: string; weekly?: boolean }): Message {
  const weekly = opts.weekly !== false; // default keeps the weekly wording
  const subject = weekly ? `Confirm weekly reports for ${opts.site}` : `Confirm your ${opts.site} report request`;
  const intro = weekly
    ? `Someone asked to send the ${opts.site} break-fix report to ${opts.recipient}: ${opts.what}.`
    : `Someone asked to send the ${opts.site} break-fix report to ${opts.recipient}: ${opts.what}. This is a one-time request; no weekly schedule is set up.`;
  const action = weekly
    ? "To confirm, open this link:"
    : "To confirm this address and receive the report, open this link:";
  const text =
    `${intro}\n\n` +
    `${action}\n${opts.confirmUrl}\n\n` +
    `If you didn't ask for this, ignore this email. Nothing is sent to you unless you confirm.\n`;
  const html =
    `<div style="font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d2433;max-width:520px;margin:0 auto;padding:16px">` +
    `<h2 style="margin:0 0 8px">${esc(subject)}</h2>` +
    `<p style="line-height:1.5">Someone asked to send the ${esc(opts.site)} break-fix report to <b>${esc(opts.recipient)}</b>: ${esc(opts.what)}.` +
    `${weekly ? "" : " This is a one-time request; no weekly schedule is set up."}</p>` +
    `<p><a href="${esc(opts.confirmUrl)}" style="display:inline-block;background:#f38020;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:600">Confirm</a></p>` +
    `<p style="color:#667085;font-size:12px">If you didn't ask for this, ignore this email. Nothing is sent to you unless you confirm.</p></div>`;
  return { subject, text, html };
}

// ---------- Transport ----------

/** Live when the Email Service binding and a sender address are both set; otherwise messages are only logged. */
export function mailMode(env: Pick<MailEnv, "EMAIL" | "EMAIL_FROM">): "live" | "simulated" {
  return env.EMAIL && env.EMAIL_FROM?.trim() ? "live" : "simulated";
}

/** A plain-language reason for an Email Service error, from its `code`. */
export function friendlyMailError(err: unknown): string {
  const code = typeof err === "object" && err && "code" in err ? String((err as { code: unknown }).code) : "";
  const message = err instanceof Error ? err.message : String(err);
  const reasons: Record<string, string> = {
    E_RECIPIENT_PLAN_RESTRICTED: "Cloudflare's free plan only sends to verified destination addresses in your account. Verify this address in Email Routing, or move to the Workers Paid plan.",
    E_RECIPIENT_NOT_ALLOWED: "This address isn't allowed by the sending binding or plan.",
    E_RECIPIENT_SUPPRESSED: "This address is on Cloudflare's suppression list (it bounced or reported spam before).",
    E_SENDER_DOMAIN_NOT_AVAILABLE: "The sender's domain isn't onboarded to Cloudflare Email Service.",
    E_SENDER_DOMAIN_NOT_CONFIGURED: "Email Sending isn't set up for this account or domain yet.",
    E_SENDER_NOT_VERIFIED: "The sender address isn't allowed by the binding.",
    E_EMAIL_SENDING_NOT_READY: "Email Sending onboarding isn't finished yet.",
    E_DAILY_LIMIT_EXCEEDED: "Cloudflare's daily sending limit was reached.",
    E_RATE_LIMIT_EXCEEDED: "Cloudflare's sending rate limit was hit; it will retry.",
    E_DELIVERY_FAILED: "The recipient's mail server rejected the message.",
    E_ACCOUNT_SUSPENDED: "Sending is paused on this Cloudflare account.",
    E_VALIDATION_ERROR: "Cloudflare rejected the message as invalid.",
  };
  return (reasons[code] ?? message).slice(0, 300);
}

/** Sends one message. Simulated (nothing leaves the Worker) unless live delivery is configured. Throws on a send error. */
export async function sendMail(env: MailEnv, to: string, msg: Message): Promise<{ mode: "sent" | "simulated"; detail: string }> {
  if (mailMode(env) === "simulated") return { mode: "simulated", detail: "Email delivery isn't configured, so this was logged but not sent." };
  const res = await env.EMAIL!.send({ to, from: { email: env.EMAIL_FROM!.trim(), name: SENDER_NAME }, subject: msg.subject, text: msg.text, html: msg.html });
  return { mode: "sent", detail: res?.messageId ? `Cloudflare Email Service, message ${res.messageId}` : "Cloudflare Email Service" };
}
