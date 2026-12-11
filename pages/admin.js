// Admin page for emailed reports. Talks to /api/sites/:site/admin/email-reports with the ADMIN_TOKEN as a Bearer token.
const API = (window.AGENT_API || "").replace(/\/$/, "");
const SITE = window.pickSite();
const BASE = `${API || location.origin}/api/sites/${SITE}/admin/email-reports`;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const when = (ts) => (ts ? new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "never");

$("site-name").textContent = SITE;
mountSiteSelect($("site-select"), SITE);
$("back-link").href = `index.html?site=${SITE}`;
const store = {
  get: () => { try { return sessionStorage.getItem("adminToken") || ""; } catch { return ""; } },
  set: (v) => { try { v ? sessionStorage.setItem("adminToken", v) : sessionStorage.removeItem("adminToken"); } catch {} },
};
let token = store.get();
let state = null;

function say(id, text, isError = false) {
  const el = $(id);
  el.textContent = text;
  el.style.color = isError ? "var(--bad)" : "";
}

async function call(path, { method = "GET", body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    signOut("That token wasn't accepted.");
    throw new Error("Unauthorized");
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function signOut(message = "") {
  token = "";
  store.set("");
  $("app").hidden = true;
  $("login").hidden = false;
  $("signout").hidden = true;
  say("login-status", message, !!message);
}

const select = (cls, options, value) =>
  `<select class="${cls}">${options.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(value) ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
const dayOpts = REPORT_DAYS.map((n, i) => [i, n]);
const hourOpts = Array.from({ length: 24 }, (_, i) => [i, hourLabel(i)]);
const zoneOpts = (extra) => [...new Set([...REPORT_ZONES, extra])].map((z) => [z, z.replace(/_/g, " ")]);

function render() {
  const d = state;
  $("mode").className = `banner ${d.mode === "live" ? "live" : "sim"}`;
  $("mode").textContent =
    d.mode === "live"
      ? `Email delivery is live, sending from ${d.from}.`
      : "Email delivery is simulated: reports are logged below but nothing is actually sent. See the README to turn on Cloudflare Email Service.";
  $("signups").checked = d.public_signups;
  $("limits").textContent = `Up to ${d.limits.max_recipients} addresses. Public sign-ups are limited to ${d.limits.public_emails_per_day} emails a day, and one address gets at most ${d.limits.reports_per_address_per_day} reports a day from the form.`;

  $("empty").hidden = d.recipients.length > 0;
  $("rows").innerHTML = d.recipients
    .map((r) => {
      const state = !r.confirmed ? `<span class="tag pending">awaiting confirmation</span>` : "";
      const last = r.last_status === "failed" ? `<span class="tag failed" title="${esc(r.last_error)}">failed</span>` : r.last_sent_at ? `${esc(when(r.last_sent_at))} <span class="tag">${esc(r.last_status)}</span>` : "never";
      const editable = r.confirmed;
      return `<tr data-id="${r.id}">
        <td>${esc(r.email)} ${state}${r.awaiting ? `<div class="hint">Waiting to confirm: ${esc(r.awaiting)}</div>` : ""}</td>
        <td><input type="checkbox" class="f-weekly" ${r.weekly_enabled ? "checked" : ""} ${editable ? "" : "disabled"} aria-label="Weekly report for ${esc(r.email)}" /></td>
        <td>${select("f-day", dayOpts, r.day).replace("<select", editable ? "<select" : "<select disabled")}</td>
        <td>${select("f-hour", hourOpts, r.hour).replace("<select", editable ? "<select" : "<select disabled")}</td>
        <td>${select("f-tz", zoneOpts(r.tz), r.tz).replace("<select", editable ? "<select" : "<select disabled")}</td>
        <td>${r.next_run_local ? esc(r.next_run_local) : "-"}</td>
        <td>${last}</td>
        <td class="actions">
          <button type="button" class="act-save" ${editable ? "" : "disabled"}>Save</button>
          <button type="button" class="secondary act-send" ${editable ? "" : "disabled"}>Send now</button>
          <button type="button" class="danger act-remove">Remove</button>
        </td></tr>`;
    })
    .join("");

  $("log").innerHTML = d.log
    .map((l) => `<tr><td>${esc(when(l.ts))}</td><td>${esc(l.kind)}</td><td>${esc(l.recipient)}</td><td>${esc(l.status)}</td><td>${esc(l.via)}</td><td>${esc(l.detail)}</td></tr>`)
    .join("");
}

async function load() {
  state = await call("");
  $("login").hidden = true;
  $("app").hidden = false;
  $("signout").hidden = false;
  render();
}

$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  token = $("token").value.trim();
  $("token").value = "";
  say("login-status", "Checking…");
  try {
    await load();
    store.set(token);
    say("login-status", "");
  } catch (err) {
    if (err.message !== "Unauthorized") say("login-status", String(err.message || err), true);
  }
});
$("signout").addEventListener("click", () => signOut());

$("rows").addEventListener("click", async (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (!tr) return;
  const id = tr.dataset.id;
  const rec = state.recipients.find((r) => String(r.id) === id);
  const btn = e.target.closest("button");
  if (!btn || !rec) return;
  btn.disabled = true;
  try {
    if (btn.classList.contains("act-save")) {
      await call(`/${id}`, {
        method: "POST",
        body: { weekly_enabled: tr.querySelector(".f-weekly").checked, day: Number(tr.querySelector(".f-day").value), hour: Number(tr.querySelector(".f-hour").value), tz: tr.querySelector(".f-tz").value },
      });
      say("status", `Saved ${rec.email}.`);
    } else if (btn.classList.contains("act-send")) {
      const r = await call(`/${id}/send`, { method: "POST" });
      say("status", r.message);
    } else if (btn.classList.contains("act-remove")) {
      if (!confirm(`Remove ${rec.email}? They will stop getting reports.`)) return;
      await call(`/${id}`, { method: "DELETE" });
      say("status", `Removed ${rec.email}.`);
    }
    await load();
  } catch (err) {
    if (err.message !== "Unauthorized") say("status", String(err.message || err), true);
  } finally {
    btn.disabled = false;
  }
});

$("signups").addEventListener("change", async () => {
  try {
    await call("/settings", { method: "POST", body: { public_signups: $("signups").checked } });
    say("status", $("signups").checked ? "Public sign-ups are on." : "Public sign-ups are off.");
  } catch (err) {
    $("signups").checked = !$("signups").checked;
    if (err.message !== "Unauthorized") say("status", String(err.message || err), true);
  }
});

let browserZone;
try { browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch {}
fillScheduleSelects($("add-day"), $("add-hour"), $("add-tz"), { d: 1, h: 8, z: browserZone || "UTC", extraZone: browserZone });
$("add").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const r = await call("", {
      method: "POST",
      body: { email: $("add-email").value.trim(), weekly_enabled: $("add-weekly").checked, day: Number($("add-day").value), hour: Number($("add-hour").value), tz: $("add-tz").value },
    });
    $("add-email").value = "";
    say("status", `Added ${r.recipient.email}.`);
    await load();
  } catch (err) {
    if (err.message !== "Unauthorized") say("status", String(err.message || err), true);
  }
});

// On localhost the Worker needs no token, so try straight away; otherwise only if a token is remembered for this tab.
if (token || ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
  load().catch((err) => { if (err.message !== "Unauthorized") say("login-status", String(err.message || err), true); });
}
