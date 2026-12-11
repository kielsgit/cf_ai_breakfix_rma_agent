import { describe, expect, it } from "vitest";
import { confirmationEmail, esc, friendlyMailError, mailMode, normalizeEmail, reportEmail, sendMail, type MailEnv } from "../src/email";
import type { Asset, Repair } from "../src/logic";
import { buildReport, weeklyRange } from "../src/report";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const D = 86_400_000;

const asset = (serial: string, vendor: string): Asset => ({
  serial, hostname: serial.toLowerCase(), kind: "compute", name: serial, ip: null, rack: 1, row: "A", u: 1, height: 1,
  model: "M", vendor, status: "in_service", warranty_end: "2030-01-01",
});
const repair = (over: Partial<Repair>): Repair => ({
  id: "R-0001", workflow_id: "wf", serial: "S1", hostname: "s1", symptom: "", part: "psu", stage: "resolved", path: "spare",
  rma_number: null, rma_opened_at: null, part_received_at: null, sla_breached: 0, breached_stages: "", stage_started_at: null,
  stage_sla_minutes: null, warned_stage_at: null, attempts: 1, opened_at: NOW - 3 * D, closed_at: NOW - 3 * D + 7_200_000, ...over,
});

describe("addresses", () => {
  it("normalises a plain address", () => {
    expect(normalizeEmail("  Kiel@Example.COM ")).toBe("kiel@example.com");
  });

  it("rejects names, lists, injection attempts, and malformed addresses", () => {
    for (const bad of [
      "", "a@b", "no-at-sign.com", "two@@example.com", "a b@example.com", "Kiel <kiel@example.com>", "a@example.com, b@example.com",
      "a@example.com\\r\\nBcc: x@example.com", "a@example.com\nBcc: x@example.com", "<script>@example.com", "a@.example.com", "a@example..com",
      `${"x".repeat(65)}@example.com`, `a@${"x".repeat(250)}.com`, 5, null, undefined,
    ]) expect(normalizeEmail(bad)).toBeNull();
  });
});

describe("report email", () => {
  const assets = [asset("S1", "Dell"), asset("S2", "<img src=x onerror=alert(1)>")];
  const repairs = [
    repair({ id: "R-0001", serial: "S1", path: "rma", rma_number: "DL-1", rma_opened_at: NOW - 3 * D, part_received_at: NOW - 3 * D + 3_600_000 }),
    repair({ id: "R-0002", serial: "S2", part: "fan" }),
  ];
  const r = buildReport({ site: "SEA04", repairs, assets, now: NOW, range: weeklyRange(NOW) });
  const opts = { recipient: "kiel@example.com", unsubscribeUrl: "https://w.example/api/sites/SEA04/email-reports/unsubscribe?token=abc", appUrl: "https://app.example", summarySource: "template" as const };
  const m = reportEmail(r, "Two repairs were opened.", opts);

  it("has a dated subject and the summary", () => {
    expect(m.subject).toBe("SEA04 weekly business review: 2026-12-04 to 2026-12-11");
    expect(m.html).toContain("Two repairs were opened.");
    expect(m.text).toContain("Two repairs were opened.");
  });

  it("carries the tables and an unsubscribe link in both parts", () => {
    for (const part of [m.html, m.text]) expect(part).toContain("unsubscribe?token=abc");
    for (const t of ["Key numbers", "Vendor scorecard", "SLA performance"]) expect(m.html).toContain(t);
    expect(m.html).toContain("https://app.example");
    expect(m.text).toContain("## Vendor scorecard");
  });

  it("links to the same report online, in both parts", () => {
    const url = "https://app.example/?site=SEA04&report_from=2026-12-04&report_to=2026-12-11";
    expect(m.text.startsWith(`View this report online: ${url}`)).toBe(true);
    expect(m.html).toContain("View this report online");
    expect(m.html).toContain(url.replace(/&/g, "&amp;"));
  });

  it("leaves the link out when no app address is set or it is not http(s)", () => {
    for (const appUrl of [null, "", "javascript:alert(1)", "not a url"]) {
      const x = reportEmail(r, "s", { ...opts, appUrl });
      expect(x.html).not.toContain("View this report online");
      expect(x.text).not.toContain("View this report online");
    }
  });

  it("escapes everything that comes from the data", () => {
    expect(m.html).not.toContain("<img");
    expect(m.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    const hostile = reportEmail(r, "<b>bold</b> & more", { ...opts, recipient: 'a"b@example.com', unsubscribeUrl: 'https://x/?a="><script>' });
    expect(hostile.html).not.toContain("<script>");
    expect(hostile.html).not.toContain("<b>bold</b>");
    expect(hostile.html).toContain("&lt;b&gt;bold&lt;/b&gt; &amp; more");
  });

  it("says where the summary came from", () => {
    expect(m.html).toContain("Summary written in code");
    expect(reportEmail(r, "x", { ...opts, summarySource: "llm" }).html).toContain("Summary written by Workers AI");
  });

  it("handles a period with no repairs", () => {
    const empty = reportEmail(buildReport({ site: "SEA04", repairs: [], assets, now: NOW, range: weeklyRange(NOW) }), "None.", opts);
    expect(empty.html).toContain("No repairs in this period.");
  });
});

describe("confirmation email", () => {
  it("names the address and what it is for, and links to confirm", () => {
    const m = confirmationEmail({ site: "SEA04", recipient: "k@example.com", confirmUrl: "https://w.example/c?token=t", what: "the weekly report every Monday at 8:00 AM" });
    expect(m.subject).toBe("Confirm weekly reports for SEA04");
    expect(m.text).toContain("https://w.example/c?token=t");
    expect(m.html).toContain("every Monday at 8:00 AM");
    expect(m.text).toContain("ignore this email");
  });

  it("a one-off request is not worded as a weekly subscription", () => {
    const m = confirmationEmail({ site: "SFO02", recipient: "k@example.com", confirmUrl: "https://w.example/c?token=t", what: "one copy of the current report (last 7 days)", weekly: false });
    expect(m.subject).toBe("Confirm your SFO02 report request");
    expect(m.subject).not.toContain("weekly");
    expect(m.text).toContain("one-time request");
    expect(m.html).toContain("no weekly schedule is set up");
    expect(m.text).toContain("https://w.example/c?token=t");
  });
});

describe("transport", () => {
  const msg = { subject: "s", text: "t", html: "<p>t</p>" };
  const sent: unknown[] = [];
  const binding = { send: async (m: unknown) => { sent.push(m); return { messageId: "m-1" }; } };
  const env = (over: Partial<MailEnv>) => over as MailEnv;

  it("is simulated until both the binding and a sender address are set", () => {
    expect(mailMode(env({}))).toBe("simulated");
    expect(mailMode(env({ EMAIL: binding }))).toBe("simulated");
    expect(mailMode(env({ EMAIL_FROM: "reports@example.com" }))).toBe("simulated");
    expect(mailMode(env({ EMAIL: binding, EMAIL_FROM: "  " }))).toBe("simulated");
    expect(mailMode(env({ EMAIL: binding, EMAIL_FROM: "reports@example.com" }))).toBe("live");
  });

  it("does not call the binding when simulated", async () => {
    const out = await sendMail(env({ EMAIL: binding }), "a@example.com", msg);
    expect(out.mode).toBe("simulated");
    expect(sent).toHaveLength(0);
  });

  it("sends through the binding when live", async () => {
    const out = await sendMail(env({ EMAIL: binding, EMAIL_FROM: "reports@example.com" }), "a@example.com", msg);
    expect(out).toEqual({ mode: "sent", detail: "Cloudflare Email Service, message m-1" });
    expect(sent[0]).toEqual({ to: "a@example.com", from: { email: "reports@example.com", name: "Break-Fix & RMA Agent" }, ...msg });
  });

  it("lets send errors through so the caller can record them", async () => {
    const failing = { send: async () => { throw Object.assign(new Error("nope"), { code: "E_RECIPIENT_PLAN_RESTRICTED" }); } };
    await expect(sendMail(env({ EMAIL: failing, EMAIL_FROM: "reports@example.com" }), "a@example.com", msg)).rejects.toThrow("nope");
  });

  it("explains Email Service error codes in plain words", () => {
    expect(friendlyMailError(Object.assign(new Error("x"), { code: "E_RECIPIENT_PLAN_RESTRICTED" }))).toContain("free plan");
    expect(friendlyMailError(Object.assign(new Error("x"), { code: "E_SENDER_DOMAIN_NOT_AVAILABLE" }))).toContain("onboarded");
    expect(friendlyMailError(new Error("something else"))).toBe("something else");
    expect(friendlyMailError("plain string")).toBe("plain string");
  });
});

describe("escaping", () => {
  it("escapes the five HTML characters", () => {
    expect(esc(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(esc(null)).toBe("");
  });
});
