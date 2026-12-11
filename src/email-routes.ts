// Routes for emailed reports: the public form, the confirm and unsubscribe pages, and the admin API.
import type { SiteAgent } from "./site";
import { esc, type MailEnv } from "./email";
import { adminAccess, json } from "./http";

const stubFor = (env: Env, site: string) => env.SITE.get(env.SITE.idFromName(site)) as unknown as DurableObjectStub<SiteAgent>;

/** A small standalone page for the links in emails. Everything dynamic is escaped by the caller. */
function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;background:#f6f7f9;color:#1d2433;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #e4e7ec;border-radius:10px;padding:24px 28px;max-width:460px;line-height:1.5}h1{font-size:18px;margin:0 0 8px}
button{font:inherit;border:0;border-radius:6px;padding:9px 16px;background:#f38020;color:#fff;font-weight:600;cursor:pointer}p.h{color:#667085;font-size:13px}</style></head>
<body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 4000) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Returns a response if the path belongs to emailed reports, otherwise null so the router carries on. */
export async function handleEmailRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const origin = url.origin;

  // ----- The public form, and the links in emails -----
  const pub = url.pathname.match(/^\/api\/sites\/([A-Za-z]{3}\d{2})\/email-reports(?:\/(confirm|unsubscribe))?$/);
  if (pub) {
    const site = pub[1].toUpperCase();
    const action = pub[2];
    const stub = stubFor(env, site);
    if (!action) {
      if (request.method !== "POST") return json({ error: "POST required" }, 405);
      const result = await stub.emailSubscribe(site, await readJson(request), origin);
      return json(result, result.ok ? 200 : result.status);
    }
    const token = url.searchParams.get("token") ?? "";
    if (action === "confirm") {
      if (request.method === "POST") {
        const r = await stub.emailConfirm(site, token, origin);
        return page(r.ok ? "Confirmed" : "Link not valid", `<p>${esc(r.message)}</p>`, r.ok ? 200 : 400);
      }
      if (request.method !== "GET") return json({ error: "GET or POST required" }, 405);
      const p = await stub.emailConfirmPreview(token);
      if (!p.ok) return page("Link not valid", "<p>This link isn't valid any more. It may have been used, or the address was removed.</p>", 400);
      if (p.already) return page("Already confirmed", `<p>${esc(p.email)} is already confirmed.</p>`);
      return page(
        `Confirm ${site} reports`,
        `<p>Send the ${esc(site)} break-fix report to <b>${esc(p.email)}</b>: ${esc(p.what)}.</p><form method="post"><button type="submit">Confirm</button></form><p class="h">If you didn't ask for this, close this page. Nothing is sent unless you confirm.</p>`,
      );
    }
    // unsubscribe
    if (request.method === "POST") {
      const r = await stub.emailUnsubscribe(site, token);
      return page(r.ok ? "Unsubscribed" : "Link not valid", `<p>${esc(r.message)}</p>`, r.ok ? 200 : 400);
    }
    if (request.method !== "GET") return json({ error: "GET or POST required" }, 405);
    const p = await stub.emailUnsubscribePreview(token);
    if (!p.ok) return page("Link not valid", "<p>This link isn't valid any more. The address may already be removed.</p>", 400);
    return page(`Unsubscribe from ${site} reports`, `<p>Stop sending the ${esc(site)} break-fix report to <b>${esc(p.email)}</b>?</p><form method="post"><button type="submit">Unsubscribe</button></form>`);
  }

  // ----- The administrator's API -----
  const adm = url.pathname.match(/^\/api\/sites\/([A-Za-z]{3}\d{2})\/admin\/email-reports(?:\/(settings|\d+)(?:\/(send))?)?$/);
  if (!adm) return null;
  const access = adminAccess(request, (env as MailEnv).ADMIN_TOKEN, url.hostname);
  const noStore = { "Cache-Control": "no-store" };
  if (access === "not_configured") {
    return json({ ok: false, error: "The admin API is off until an ADMIN_TOKEN secret is set. Run: npx wrangler secret put ADMIN_TOKEN" }, 503, noStore);
  }
  if (access === "unauthorized") return json({ ok: false, error: "Unauthorized: send Authorization: Bearer <ADMIN_TOKEN>." }, 401, noStore);

  const site = adm[1].toUpperCase();
  const stub = stubFor(env, site);
  const target = adm[2];
  const send = adm[3] === "send";
  const reply = (r: { ok: boolean; status?: number }) => json(r, r.ok ? 200 : (r.status ?? 400), noStore);

  if (!target) {
    if (request.method === "GET") return json(await stub.adminEmailOverview(site, origin), 200, noStore);
    if (request.method === "POST") return reply(await stub.adminEmailAdd(site, await readJson(request), origin));
    return json({ error: "GET or POST required" }, 405, noStore);
  }
  if (target === "settings") {
    if (request.method !== "POST") return json({ error: "POST required" }, 405, noStore);
    return reply(await stub.adminEmailSettings(site, await readJson(request)));
  }
  const id = Number(target);
  if (send) {
    if (request.method !== "POST") return json({ error: "POST required" }, 405, noStore);
    return reply(await stub.adminEmailSend(site, id, origin));
  }
  if (request.method === "DELETE") return reply(await stub.adminEmailRemove(site, id));
  if (request.method === "POST" || request.method === "PATCH") return reply(await stub.adminEmailUpdate(site, id, await readJson(request)));
  return json({ error: "POST, PATCH, or DELETE required" }, 405, noStore);
}

