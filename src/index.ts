// Worker entry point: routes the API and real-time chat to the right site's Durable Object.
import type { SiteAgent } from "./site";

export { SiteAgent } from "./site";
export { RepairWorkflow } from "./workflow";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    // /api/sites/:site/(ws|state|chat|sla|dcim|report|reset)
    const m = url.pathname.match(/^\/api\/sites\/([A-Za-z]{3}\d{2})\/(ws|state|chat|sla|dcim|report|reset)$/);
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
        const reply = await stub.chat(site, body.text.trim().slice(0, 1000));
        return json({ reply });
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
        const result = await stub.report(site, { from: body?.from, to: body?.to });
        return json(result, result.ok ? 200 : 400);
      }
      case "reset":
        if (request.method !== "POST") return json({ error: "POST required" }, 405);
        return json(await stub.reset(site));
    }
    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
