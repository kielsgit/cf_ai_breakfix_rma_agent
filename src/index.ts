// Worker entry point: routes the API and real-time chat to the right site's Durable Object.
import { exportFileName, isExportSection, reportTable, toDelimited } from "./report";
import { handleEmailRoutes } from "./email-routes";
import { CORS, json } from "./http";
import type { SiteAgent } from "./site";

export { SiteAgent } from "./site";
export { RepairWorkflow } from "./workflow";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    const emailResponse = await handleEmailRoutes(request, env, url);
    if (emailResponse) return emailResponse;

    // /api/sites/:site/(ws|state|chat|sla|dcim|report|report.csv|reset)
    const m = url.pathname.match(/^\/api\/sites\/([A-Za-z]{3}\d{2})\/(ws|state|chat|sla|dcim|report|report\.csv|reset)$/);
    if (!m) {
      if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
      return env.ASSETS.fetch(request); // the Pages UI, for local dev on one origin
    }
    const site = m[1].toUpperCase();
    const stub = env.SITE.get(env.SITE.idFromName(site)) as unknown as DurableObjectStub<SiteAgent>;

    switch (m[2]) {
      case "ws": {
        if (request.headers.get("Upgrade") !== "websocket") return json({ error: "Expected WebSocket upgrade" }, 426);
        const target = new URL(request.url);
        target.searchParams.set("site", site);
        return stub.fetch(new Request(target.toString(), request));
      }
      case "state":
        return json(await stub.getState(site));
      case "chat": {
        if (request.method !== "POST") return json({ error: "POST required" }, 405);
        const body = (await request.json().catch(() => ({}))) as { text?: string };
        if (!body.text?.trim()) return json({ error: "text is required" }, 400);
        const res = await stub.chatRequest(site, body.text.trim().slice(0, 1000));
        if (res.limited) return json({ reply: res.reply, limited: true, retry_after_s: res.retry_after_s }, 429, { "Retry-After": String(res.retry_after_s) });
        return json({ reply: res.reply });
      }
      case "sla": {
        if (request.method !== "POST") return json({ error: "POST required" }, 405);
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const result = await stub.setSlaTargets(site, body);
        return json(result, result.ok ? 200 : 400);
      }
      case "dcim": {
        if (request.method !== "POST") return json({ error: "POST required" }, 405);
        // Replacing a site's DCIM records is an admin action. Set ADMIN_TOKEN (a Worker secret) to require it.
        const token = (env as Env & { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
        if (token && request.headers.get("Authorization") !== `Bearer ${token}`) {
          return json({ ok: false, errors: ["Unauthorized: send Authorization: Bearer <ADMIN_TOKEN>."] }, 401);
        }
        const body = (await request.json().catch(() => null)) as { items?: unknown; source?: string } | unknown[] | null;
        const items = Array.isArray(body) ? body : body?.items;
        const source = !Array.isArray(body) && typeof body?.source === "string" ? body.source : "dcTrack export";
        const result = await stub.importDcimExport(site, items, source);
        return json(result, result.ok ? 200 : 400);
      }
      case "report": {
        if (request.method !== "POST") return json({ error: "POST required" }, 405);
        // No body (or no dates) is the weekly report; {"from":"YYYY-MM-DD","to":"YYYY-MM-DD"} is an ad-hoc report.
        const body = (await request.json().catch(() => ({}))) as { from?: unknown; to?: unknown } | null;
        const result = await stub.publicReport(site, { from: body?.from, to: body?.to });
        if ("limited" in result) return json(result, 429, { "Retry-After": String(result.retry_after_s) });
        return json(result, result.ok ? 200 : 400);
      }
      case "report.csv": {
        // The report figures as a spreadsheet file. GET, so Google Sheets can pull it with =IMPORTDATA("<this URL>").
        // Query: from and to (YYYY-MM-DD, UTC) for an ad-hoc range, otherwise the last 7 days;
        // section = all | summary | parts | sla | vendors | repairs; format = csv | tsv; download=1 to save as a file.
        if (request.method !== "GET") return json({ error: "GET required" }, 405);
        const q = url.searchParams;
        const section = q.get("section") ?? "all";
        const format = q.get("format") ?? "csv";
        if (!isExportSection(section)) return json({ ok: false, error: "section must be all, summary, parts, sla, vendors, or repairs." }, 400);
        if (format !== "csv" && format !== "tsv") return json({ ok: false, error: "format must be csv or tsv." }, 400);
        const result = await stub.reportData(site, { from: q.get("from") ?? undefined, to: q.get("to") ?? undefined });
        if (!result.ok) return json(result, 400);
        const headers: Record<string, string> = {
          "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "text/tab-separated-values; charset=utf-8",
          "Cache-Control": "no-store",
          "Access-Control-Expose-Headers": "Content-Disposition",
          ...CORS,
        };
        if (q.get("download") === "1") headers["Content-Disposition"] = `attachment; filename="${exportFileName(result.report, section, format)}"`;
        return new Response(toDelimited(reportTable(result.report, section), format), { headers });
      }
      case "reset":
        if (request.method !== "POST") return json({ error: "POST required" }, 405);
        return json(await stub.reset(site));
    }
    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
