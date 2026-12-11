// Small HTTP helpers shared by the Worker's routes.
export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS, ...extra } });

/** Compares two strings in time that doesn't depend on where they first differ. */
export function safeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export const isLocalHost = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname) || hostname.endsWith(".localhost");

/**
 * Admin access. With ADMIN_TOKEN set, the request must send it as a Bearer token. Without one, the admin
 * routes are open on localhost (local development) and closed everywhere else, so a deployed Worker never
 * exposes the email list by accident.
 */
export function adminAccess(request: Request, token: string | undefined, hostname: string): "ok" | "unauthorized" | "not_configured" {
  const t = token?.trim();
  if (!t) return isLocalHost(hostname) ? "ok" : "not_configured";
  return safeEqual(request.headers.get("Authorization") ?? "", `Bearer ${t}`) ? "ok" : "unauthorized";
}
