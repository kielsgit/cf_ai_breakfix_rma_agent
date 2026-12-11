// Chat UI for the Break-Fix & RMA Agent. Plain JavaScript, no build step.
// Real-time: one WebSocket to the site's Durable Object; every change is pushed to all viewers.
const API = (window.AGENT_API || "").replace(/\/$/, "");
const SITE = window.pickSite();
const WS_URL = (API || location.origin).replace(/^http/, "ws") + `/api/sites/${SITE}/ws`;

const $ = (id) => document.getElementById(id);
let ws = null;
let state = null;
let clockOffset = 0; // server time minus browser time, for SLA countdowns
let retry = 0;
let thinking = false; // waiting on the agent's reply to a chat message

const SLA_STAGES = [
  ["awaiting_part", "Vendor RMA part delivery", "Part delivery", "From RMA opened to part on site. Breach escalates to the vendor account team."],
  ["awaiting_replacement", "On-site part replacement", "Replacement", "From spare reserved or part arrived to part swapped. Breach escalates to the site lead."],
  ["awaiting_validation", "Validation (burn-in and health checks)", "Validation", "From part swapped to validation result. Breach escalates to the site lead."],
];
const SLA_SHORT = Object.fromEntries(SLA_STAGES.map(([k, , short]) => [k, short]));

const STEP_ACTIONS = {
  awaiting_part: [["part_received", "RMA part arrived"]],
  awaiting_replacement: [["part_replaced", "Part replaced"]],
  awaiting_validation: [["validation_passed", "Validation passed"], ["validation_failed", "Validation failed"]],
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const dateTime = (ts) => new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const pretty = (s) => String(s).replace(/_/g, " ");

function connect() {
  ws = new WebSocket(WS_URL);
  ws.onopen = () => {
    retry = 0;
    $("conn").textContent = "live";
    $("conn").className = "conn on";
  };
  ws.onclose = () => {
    $("conn").textContent = "reconnecting";
    $("conn").className = "conn off";
    setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === "state") {
      state = msg.state;
      clockOffset = state.now - Date.now();
      renderAll();
    } else if (msg.type === "limited") {
      // Over the chat rate limit: a notice for this browser only (the server stored nothing).
      removeThinking();
      thinking = false;
      notices.push({ role: "assistant", kind: "chat", ts: Date.now(), content: msg.message, notice: true });
      renderMessages();
    } else if (msg.type === "error") {
      setSlaStatus(msg.error, true);
    } else if (msg.type === "message") {
      removeThinking();
      appendMessage(msg.message);
      if (msg.message.role === "user") thinking = true;
      else if (msg.message.kind === "chat") thinking = false; // the reply arrived
      if (thinking) showThinking();
    }
  };
}

function send(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

// ---------- Chat ----------

const notices = []; // messages only this browser sees, such as the rate-limit pause; kept for a minute

function appendMessage(m) {
  const box = $("messages");
  const div = document.createElement("div");
  div.className = `msg ${m.kind === "step" ? "step" : m.role}${m.notice ? " notice" : ""}`;
  div.innerHTML = `${esc(m.content)}<span class="ts">${m.kind === "step" ? "workflow · " : ""}${time(m.ts)}</span>`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function showThinking() {
  if ($("thinking")) return;
  const div = document.createElement("div");
  div.className = "msg assistant thinking";
  div.id = "thinking";
  div.textContent = "Thinking…";
  $("messages").appendChild(div);
  $("messages").scrollTop = $("messages").scrollHeight;
}

function removeThinking() {
  $("thinking")?.remove();
}

function renderMessages() {
  $("messages").innerHTML = "";
  if (!state.messages.length) {
    appendMessage({
      role: "assistant",
      kind: "chat",
      ts: state.now,
      content:
        `I track break-fix and RMAs for ${state.site}. Report a failure with the hostname or rack and U, plus the symptom. ` +
        "I'll check the DCIM record and spares, open an RMA if needed, and walk the repair through to validation.",
    });
  }
  state.messages.forEach(appendMessage);
  while (notices.length && Date.now() - notices[0].ts > 60_000) notices.shift();
  notices.forEach(appendMessage);
  // A state update from another repair re-renders the chat; keep the indicator if a reply is still due.
  if (thinking) showThinking();
}

// ---------- Dashboard ----------

function renderMetrics() {
  const m = state.metrics;
  const tiles = [
    ["Availability", `${m.availability_pct}%`, `${m.assets_out} of ${m.assets_total} devices out`, m.assets_out > 0],
    ["Open repairs", m.open_repairs, "in the workflow", false],
    ["MTTR (30 days)", m.mttr_30d, "resolved repairs", false],
    ["SLA breaches", m.sla_breaches_open, "on open repairs", m.sla_breaches_open > 0],
  ];
  $("metrics").innerHTML = tiles
    .map(([label, value, note, bad]) => `<div class="metric ${bad ? "bad" : ""}"><div class="label">${label}</div><div class="value">${esc(value)}</div><div class="note">${note}</div></div>`)
    .join("");
}

function countdown(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function slaText(r) {
  if (!r.sla) return "";
  const name = SLA_SHORT[r.sla.stage] || "Stage";
  if (r.sla.breached) return `<span class="sla bad">${name} SLA breached</span>`;
  const left = r.sla.deadline - (Date.now() + clockOffset);
  return `<span class="sla ok" data-deadline="${r.sla.deadline}" data-name="${name}">${name} SLA: ${countdown(left)} left</span>`;
}

function renderRepairs() {
  const open = state.repairs.filter((r) => STEP_ACTIONS[r.stage] || r.stage === "verifying");
  $("open-repairs").innerHTML = open.length
    ? open
        .map((r) => {
          const actions = (STEP_ACTIONS[r.stage] || [])
            .map(([ev, label]) => `<button class="small ${ev === "validation_failed" ? "secondary" : ""}" data-repair="${r.id}" data-event="${ev}">${label}</button>`)
            .join("");
          const timeline = r.events.map((e) => `<li><span>${time(e.ts)}</span>${esc(e.message)}</li>`).join("");
          return `<div class="repair ${(r.sla && r.sla.breached) || (r.breached || []).length ? "breached" : ""}">
            <div class="repair-head">
              <div><b>${r.id}</b> ${esc(r.hostname)}<button type="button" class="linkish locate" data-locate="${esc(r.hostname)}">Locate in rack</button>
                <span class="tag">${r.part.toUpperCase()}</span>
                <span class="tag stage">${pretty(r.stage)}</span>
                ${r.path ? `<span class="tag ${r.path}">${r.path === "rma" ? `RMA ${esc(r.rma_number)}` : "on-site spare"}</span>` : ""}
                ${(r.breached || []).filter((st) => !(r.sla && r.sla.stage === st)).map((st) => `<span class="tag missed">${SLA_SHORT[st]} SLA missed</span>`).join("")}
              </div>
              ${slaText(r)}
            </div>
            <div class="symptom">${esc(r.symptom)}</div>
            ${actions ? `<div class="actions">${actions}</div>` : ""}
            <ul class="timeline">${timeline}</ul>
          </div>`;
        })
        .join("")
    : `<div class="empty">No open repairs. Report a failure in the chat to start one.</div>`;

  const closed = state.repairs.filter((r) => !STEP_ACTIONS[r.stage] && r.stage !== "verifying");
  const bySerial = Object.fromEntries(state.assets.map((a) => [a.serial, a]));
  $("closed-repairs").innerHTML = closed
    .map((r) => {
      const a = bySerial[r.serial];
      const ttr = r.closed_at ? fmtMinutes(Math.max(1, Math.round((r.closed_at - r.opened_at) / 60000))) : "";
      const how = r.path === "rma" ? `RMA ${esc(r.rma_number)}` : r.path === "spare" ? "on-site spare" : "";
      const missed = (r.breached || []).map((st) => `<span class="tag missed">${SLA_SHORT[st]} SLA missed</span>`).join("");
      return `<div class="closed-item">
        <div class="closed-top"><span class="outcome ${r.stage}">${pretty(r.stage)}</span>
          ${a ? `<i class="k ${a.kind}" title="${esc(KIND_LABELS[a.kind])}"></i>` : ""}<b>${r.id}</b> ${esc(a ? a.name : r.hostname)}
          <span class="tag">${r.part.toUpperCase()}</span></div>
        <div class="closed-sym">${esc(r.symptom)}</div>
        <div class="closed-meta">${[a && `${esc(a.vendor)} ${esc(a.model)}`, how, ttr && `repaired in ${ttr}`, dateTime(r.closed_at)].filter(Boolean).join(" · ")} ${missed}</div>
      </div>`;
    })
    .join("");
}

// ---------- Rack elevations (drawn from the DCIM records) ----------

const LABEL_FIELDS = { name: "Name", serial: "Serial Number", ip: "IP Address", hostname: "Hostname", make: "Make", model: "Model" };
const KIND_LABELS = { gpu: "GPU server", compute: "CPU server", storage: "Storage server", network: "Network switch", management: "Management", passive: "Passive" };

/** The DCIM field shown on each device. Make is stored as the vendor. */
const labelValue = (d, field) => (field === "make" ? d.vendor : d[field]) || "";

/** What a cabinet is for, from the devices in it. */
function cabinetRole(devices, units) {
  const has = (k) => devices.some((d) => d.kind === k);
  const count = (k) => devices.filter((d) => d.kind === k).length;
  const used = devices.reduce((n, d) => n + d.height, 0);
  if (has("gpu")) return "GPU compute";
  if (has("storage")) return has("management") ? "Storage and management" : "Storage";
  if (has("compute")) return "CPU compute";
  if (count("passive") >= 4) return "Network core";
  return used < units / 4 ? "Network and management · room to grow" : "Network and management";
}
let labelField = "name";
try {
  const saved = localStorage.getItem("rackLabel");
  if (saved && LABEL_FIELDS[saved]) labelField = saved;
} catch {
  /* storage unavailable: keep the default */
}

// Text typed in the search box. Every word must appear somewhere in a device's details or its cabinet name.
let searchTerms = [];
let searchCursor = -1; // which match Enter / the arrows last jumped to

/** Everything a device can be found by, lower-cased: label fields, class, location, and its cabinet. */
function deviceHaystack(d) {
  return [d.name, d.serial, d.ip, d.hostname, d.vendor, d.model, KIND_LABELS[d.kind], d.kind, cabinetName(d.rack), `r${String(d.rack).padStart(2, "0")}`, `u${d.u}`, d.status.replace("_", " ")]
    .filter(Boolean).join(" ").toLowerCase();
}
const searchHit = (d) => searchTerms.every((t) => deviceHaystack(d).includes(t));

// Device classes picked in the legend. Empty means no filter: every device shows normally.
const classFilter = new Set();

/** Counts per class for the legend, and the line that summarizes the current highlight. */
function renderClassFilter() {
  const counts = {};
  for (const a of state.assets) {
    const c = (counts[a.kind] ||= { total: 0, out: 0 });
    c.total++;
    if (a.status === "in_repair" || a.status === "down") c.out++;
  }
  document.querySelectorAll("#class-filter .kf").forEach((btn) => {
    const c = counts[btn.dataset.kind] || { total: 0, out: 0 };
    btn.setAttribute("aria-pressed", String(classFilter.has(btn.dataset.kind)));
    btn.querySelector(".cnt").innerHTML = c.out ? `${c.total} · <b>${c.out} out</b>` : String(c.total);
  });
  const active = classFilter.size > 0;
  $("class-clear").hidden = !active;
  $("class-summary").hidden = !active;
  if (active) {
    const picked = state.assets.filter((a) => classFilter.has(a.kind));
    const out = picked.filter((a) => a.status === "in_repair" || a.status === "down").length;
    const cabinets = new Set(picked.map((a) => a.rack)).size;
    $("class-summary").textContent = `${picked.length} highlighted in ${cabinets} cabinet${cabinets === 1 ? "" : "s"}${out ? `, ${out} out of service` : ""}`;
  }
}

function cabinetName(rack) {
  return `${state.site}-R${String(rack).padStart(2, "0")}`;
}

function renderRacks() {
  hideRackTip(); // the devices under the pointer are about to be replaced
  const units = (state.dcim && state.dcim.rack_units) || 48;
  const scroller = $("racks");
  const keepLeft = scroller.scrollLeft; // a state update shouldn't jump the view back to the first cabinet
  const racks = {};
  state.assets.forEach((a) => (racks[a.rack] ||= []).push(a));
  const rackNums = Object.keys(racks).map(Number).sort((a, b) => a - b);
  const rows = {};
  for (const n of rackNums) (rows[racks[n][0].row || "—"] ||= []).push(n);
  $("rack-label").value = labelField;
  const synced = state.dcim && state.dcim.synced_at ? ` · synced ${dateTime(state.dcim.synced_at)}` : "";
  const rowCount = Object.keys(rows).length;
  $("dcim-source").textContent = `From DCIM: ${(state.dcim && state.dcim.source) || "asset records"} · ${state.assets.length} devices · ${rackNums.length} cabinets${rowCount > 1 ? ` in ${rowCount} rows` : ""} · ${units} RU${synced}`;

  let hits = 0;
  const hitRacks = new Set();
  const drawRack = (rack) => {
    const devices = racks[rack];
    const before = hits;
    const used = new Set();
    devices.forEach((d) => { for (let ru = d.u; ru < d.u + d.height; ru++) used.add(ru); });
    // Row 1 of the grid is the top of the cabinet (RU 48); RU 1 is the bottom row.
    const ruLabels = Array.from({ length: units }, (_, i) => {
      const ru = units - i;
      return `<div class="ru ${used.has(ru) ? "used" : ""}" style="grid-row:${i + 1}">${ru}</div>`;
    }).join("");
    const devs = devices
      .map((d) => {
        const top = units - (d.u + d.height - 1) + 1;
        const label = labelValue(d, labelField) || "—"; // e.g. a patch panel has no hostname or IP
        const span = d.height > 1 ? `U${d.u}-U${d.u + d.height - 1}` : `U${d.u}`;
        const tip = [d.name, KIND_LABELS[d.kind], `${d.vendor} ${d.model}`, d.serial, d.ip, d.hostname, `${span} (${d.height} RU)`, d.warranty_end && `warranty to ${d.warranty_end}`, d.kind === "passive" ? "" : d.status.replace("_", " ")]
          .filter(Boolean).join(" · ");
        // Tall devices have room for a second line; show the model unless it's already the label.
        const subText = labelField === "model" ? `${d.vendor} · ${d.height} RU` : `${d.model} · ${d.height} RU`;
        const sub = d.height >= 3 ? `<span class="sub">${esc(subText)}</span>` : "";
        const dot = d.status === "in_repair" || d.status === "down" ? '<i class="dot"></i>' : "";
        const host = d.kind === "passive" ? "" : `data-host="${esc(d.hostname || d.name)}"`;
        const hit = searchTerms.length > 0 && searchHit(d) && (classFilter.size === 0 || classFilter.has(d.kind));
        if (hit) hits++;
        const focus = searchTerms.length > 0 ? (hit ? "hl hit" : "dim") : classFilter.size === 0 ? "" : classFilter.has(d.kind) ? "hl" : "dim";
        return `<button class="dev ${d.kind} st-${d.status} ${d.height === 1 ? "h1" : ""} ${focus}" style="grid-row:${top} / span ${d.height}" ${host} title="${esc(tip)}" data-tip="${esc(tip)}">${dot}<span class="lbl">${esc(label)}</span>${sub}</button>`;
      })
      .join("");
    if (hits > before) hitRacks.add(rack);
    return `<div class="rack ${hits > before ? "has-hit" : ""}" id="cab-${rack}" data-rack="${rack}"><div class="rack-title">${esc(cabinetName(rack))}<span>${units} RU</span></div><div class="rack-role">${cabinetRole(devices, units)}</div>
      <div class="elev"><div class="slots"></div>${ruLabels}${devs}</div></div>`;
  };

  scroller.innerHTML = Object.entries(rows)
    .map(([row, nums]) => {
      const range = nums.length > 1 ? `${cabinetName(nums[0]).split("-").pop()} to ${cabinetName(nums.at(-1)).split("-").pop()}` : cabinetName(nums[0]);
      return `<section class="row-group" data-row="${esc(row)}"><div class="row-label">Row ${esc(row)} <span>· ${range} · ${nums.length} cabinet${nums.length === 1 ? "" : "s"}</span></div>
        <div class="row-racks">${nums.map(drawRack).join("")}</div></section>`;
    })
    .join("");
  scroller.scrollLeft = keepLeft;
  renderSearchStatus(hits, hitRacks.size);

  const jump = $("rack-jump");
  const options = Object.entries(rows)
    .map(([row, nums]) => `<optgroup label="Row ${esc(row)}">${nums.map((n) => `<option value="${n}">${esc(cabinetName(n))} · ${cabinetRole(racks[n], units)}</option>`).join("")}</optgroup>`)
    .join("");
  if (jump.dataset.options !== options) {
    jump.innerHTML = options;
    jump.dataset.options = options;
  }
  updateRackRange();
}

// ---------- Full label on hover ----------
// A device's label is cut off with "…" when it doesn't fit. Hovering (or focusing) a device whose label, or the
// model line under it, is cut off shows it in full straight away, with the device's details. Labels that fit
// keep the browser's own tooltip, so nothing is shown twice.
let rackTip = null;
let tipDev = null;
const isCut = (el) => !!el && el.scrollWidth > el.clientWidth + 1;

function hideRackTip() {
  if (rackTip) rackTip.hidden = true;
  if (tipDev) {
    if (tipDev.dataset.tip) tipDev.title = tipDev.dataset.tip; // give the browser tooltip back
    tipDev = null;
  }
}

function showRackTip(dev) {
  const lbl = dev.querySelector(".lbl");
  const sub = dev.querySelector(".sub");
  if (!isCut(lbl) && !isCut(sub)) return;
  if (!rackTip) {
    rackTip = document.createElement("div");
    rackTip.className = "rack-tip";
    rackTip.setAttribute("role", "tooltip");
    document.body.appendChild(rackTip);
  }
  const details = (dev.dataset.tip || "").split(" · ").filter(Boolean);
  rackTip.innerHTML = `<b>${esc(lbl.textContent)}</b>${isCut(sub) ? `<span>${esc(sub.textContent)}</span>` : ""}${details.map((t) => `<span class="d">${esc(t)}</span>`).join("")}`;
  dev.removeAttribute("title"); // the browser's own tooltip would repeat this one
  tipDev = dev;
  rackTip.hidden = false;
  // Beside the device, flipped to stay on screen.
  const r = dev.getBoundingClientRect();
  const t = rackTip.getBoundingClientRect();
  let x = r.right + 8;
  if (x + t.width > innerWidth - 8) x = Math.max(8, r.left - t.width - 8);
  const y = Math.min(Math.max(8, r.top + r.height / 2 - t.height / 2), Math.max(8, innerHeight - t.height - 8));
  rackTip.style.left = `${x}px`;
  rackTip.style.top = `${y}px`;
}

(() => {
  const racksEl = $("racks");
  const devOf = (e) => (e.target instanceof Element ? e.target.closest(".dev") : null);
  racksEl.addEventListener("mouseover", (e) => {
    const dev = devOf(e);
    if (dev && dev !== tipDev) { hideRackTip(); showRackTip(dev); }
  });
  racksEl.addEventListener("mouseout", (e) => {
    const dev = devOf(e);
    if (dev && !(e.relatedTarget instanceof Element && dev.contains(e.relatedTarget))) hideRackTip();
  });
  racksEl.addEventListener("focusin", (e) => { const dev = devOf(e); if (dev) showRackTip(dev); });
  racksEl.addEventListener("focusout", hideRackTip);
  racksEl.addEventListener("click", hideRackTip);
  document.addEventListener("scroll", hideRackTip, true); // any scroll moves the device away from the tip
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideRackTip(); });
})();

/** "Showing SEA04-R05 to R09 of 20" for the cabinets currently in view; keeps the jump menu in step. */
function updateRackRange() {
  const scroller = $("racks");
  const box = scroller.getBoundingClientRect();
  const cabs = [...scroller.querySelectorAll(".rack")];
  const visible = cabs.filter((c) => {
    const r = c.getBoundingClientRect();
    return r.right > box.left + 20 && r.left < box.right - 20;
  });
  if (!cabs.length || !visible.length) return;
  const first = Number(visible[0].dataset.rack);
  const last = Number(visible.at(-1).dataset.rack);
  $("rack-range").textContent =
    visible.length === cabs.length
      ? `All ${cabs.length} cabinets`
      : `Showing ${cabinetName(first)}${last !== first ? ` to R${String(last).padStart(2, "0")}` : ""} of ${cabs.length}`;
  $("rack-jump").value = String(first);
  // Scroll snapping can leave the strip a few pixels from either end, so allow some slack.
  $("rack-prev").disabled = scroller.scrollLeft <= 16;
  $("rack-next").disabled = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 16;
}

/** Scrolls the cabinet strip so a cabinet sits at the left edge. */
function showCabinet(rack, smooth = true) {
  const cab = document.getElementById(`cab-${rack}`);
  if (!cab) return;
  const scroller = $("racks");
  const left = cab.getBoundingClientRect().left - scroller.getBoundingClientRect().left + scroller.scrollLeft - 8;
  scroller.scrollTo({ left, behavior: smooth ? "smooth" : "auto" });
}

function renderSearchStatus(hits, cabinets) {
  const el = $("rack-search-status");
  const active = searchTerms.length > 0;
  $("rack-search-nav").hidden = !active || hits === 0;
  if (!active) el.textContent = "";
  else if (hits === 0) el.textContent = "No match.";
  else el.textContent = `${hits} device${hits === 1 ? "" : "s"} in ${cabinets} cabinet${cabinets === 1 ? "" : "s"}${searchCursor >= 0 ? ` · showing ${searchCursor + 1} of ${hits}` : " · Enter to jump"}`;
}

/** Moves to the next (or previous) search match and flashes it. */
function stepSearch(dir) {
  const els = [...document.querySelectorAll("#racks .dev.hit")];
  if (!els.length) return;
  searchCursor = searchCursor < 0 ? (dir > 0 ? 0 : els.length - 1) : (searchCursor + dir + els.length) % els.length;
  const el = els[searchCursor];
  el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 3000);
  renderSearchStatus(els.length, new Set(els.map((e) => e.closest(".rack").dataset.rack)).size);
}

function applySearch(text) {
  searchTerms = text.toLowerCase().split(/\s+/).filter(Boolean);
  searchCursor = -1;
  if (state) renderRacks();
  if (searchTerms.length) stepSearch(1); // go to the first match as soon as there is one
}
$("rack-search").addEventListener("input", (e) => applySearch(e.target.value));
$("rack-search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    stepSearch(e.shiftKey ? -1 : 1);
  } else if (e.key === "Escape" && e.target.value) {
    e.target.value = "";
    applySearch("");
  }
});
$("rack-search-next").addEventListener("click", () => stepSearch(1));
$("rack-search-prev").addEventListener("click", () => stepSearch(-1));

/** Brings a device into view (both the page and the cabinet strip) and flashes it. */
function locateDevice(host) {
  const el = [...document.querySelectorAll("#racks [data-host]")].find((d) => d.dataset.host === host);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  el.classList.remove("flash");
  void el.offsetWidth; // restart the animation
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 3000);
}

$("racks").addEventListener("scroll", () => requestAnimationFrame(updateRackRange), { passive: true });
window.addEventListener("resize", () => requestAnimationFrame(updateRackRange));
$("rack-prev").addEventListener("click", () => $("racks").scrollBy({ left: -3 * 176, behavior: "smooth" }));
$("rack-next").addEventListener("click", () => $("racks").scrollBy({ left: 3 * 176, behavior: "smooth" }));
$("rack-jump").addEventListener("change", (e) => showCabinet(Number(e.target.value)));

$("class-filter").addEventListener("click", (e) => {
  const btn = e.target.closest(".kf");
  if (!btn) return;
  const kind = btn.dataset.kind;
  if (classFilter.has(kind)) classFilter.delete(kind);
  else classFilter.add(kind);
  if (state) {
    renderRacks();
    renderClassFilter();
  }
});

$("class-clear").addEventListener("click", () => {
  classFilter.clear();
  if (state) {
    renderRacks();
    renderClassFilter();
  }
});

$("rack-label").addEventListener("change", (e) => {
  labelField = LABEL_FIELDS[e.target.value] ? e.target.value : "name";
  try {
    localStorage.setItem("rackLabel", labelField);
  } catch {
    /* storage unavailable: the choice lasts for this page view */
  }
  if (state) renderRacks();
});

function renderSpares() {
  $("spares").innerHTML = Object.entries(state.spares)
    .map(([part, qty]) => `<tr class="${qty === 0 ? "zero" : ""}"><td>${part.toUpperCase()}</td><td>${qty}</td></tr>`)
    .join("");
}

// ---------- SLA settings ----------

function fmtMinutes(min) {
  if (!Number.isInteger(min) || min < 1) return "";
  if (min < 60) return `${min} min`;
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  return [d && `${d} d`, h && `${h} h`, m && `${m} min`].filter(Boolean).join(" ");
}

const UNITS = [
  ["m", "minutes", 1],
  ["h", "hours", 60],
  ["d", "days", 1440],
];
const UNIT_FACTOR = Object.fromEntries(UNITS.map(([u, , f]) => [u, f]));
const SLA_MIN = 1;
const SLA_MAX = 10080; // 7 days, the longest a Workflow step waits before escalating

/** Shows a stored target in the largest unit that fits exactly: 1440 -> 1 day, 240 -> 4 hours, 90 -> 90 minutes. */
function bestUnit(min) {
  if (min % 1440 === 0) return ["d", min / 1440];
  if (min % 60 === 0) return ["h", min / 60];
  return ["m", min];
}

/** Converts what's typed to whole minutes, or null if it's out of range. 1.5 hours -> 90. */
function fieldMinutes(key) {
  const value = Number($(`sla-${key}`).value);
  const factor = UNIT_FACTOR[$(`unit-${key}`).value];
  if (!Number.isFinite(value) || value <= 0) return null;
  const minutes = Math.round(value * factor);
  return minutes >= SLA_MIN && minutes <= SLA_MAX ? minutes : null;
}

function updateField(key) {
  const minutes = fieldMinutes(key);
  const input = $(`sla-${key}`);
  input.setCustomValidity(minutes == null ? "Enter a time from 1 minute to 7 days." : "");
  const u = $(`unit-${key}`).value;
  $(`eq-${key}`).textContent =
    minutes == null ? "1 minute to 7 days" : u === "m" && minutes < 60 ? "" : "= " + fmtMinutes(minutes);
  $(`eq-${key}`).classList.toggle("bad", minutes == null);
}

function renderSlaFields() {
  const t = state.sla_targets || {};
  $("sla-fields").innerHTML = SLA_STAGES.map(([key, label, , what]) => {
    const [unit, value] = bestUnit(t[key] ?? 60);
    const options = UNITS.map(([u, name]) => `<option value="${u}" ${u === unit ? "selected" : ""}>${name}</option>`).join("");
    return `<div class="sla-field">
      <label for="sla-${key}">${label}</label>
      <div class="row">
        <input id="sla-${key}" name="${key}" type="number" min="0" step="any" required value="${value}" />
        <select id="unit-${key}" name="unit-${key}" aria-label="${label} unit">${options}</select>
        <span class="equiv" id="eq-${key}"></span>
      </div>
      <div class="what">${what}</div>
    </div>`;
  }).join("");
  for (const [key] of SLA_STAGES) updateField(key);
}

function setSlaStatus(text, isError = false) {
  const el = $("sla-status");
  el.textContent = text;
  el.className = `sla-status ${isError ? "err" : ""}`;
}

function openSlaPanel(open) {
  $("sla-panel").hidden = !open;
  $("sla-toggle").setAttribute("aria-expanded", String(open));
  setSlaStatus("");
  if (open && state) renderSlaFields();
  if (open) {
    // The panel sits at the top of the right-hand column; if that column is scrolled down to the racks,
    // bring the panel into view so opening it is never invisible.
    $("sla-panel").scrollIntoView({ behavior: "smooth", block: "start" });
    $("sla-panel").querySelector("input")?.focus({ preventScroll: true });
  }
}

$("sla-toggle").addEventListener("click", () => openSlaPanel($("sla-panel").hidden));
$("sla-cancel").addEventListener("click", () => openSlaPanel(false));

// Recalculate the equivalent when a number or a unit changes.
for (const evt of ["input", "change"]) {
  $("sla-panel").addEventListener(evt, (e) => {
    const el = e.target.closest("input, select");
    if (!el) return;
    setSlaStatus(""); // a stale "Saved" shouldn't sit next to unsaved edits
    updateField(el.id.replace(/^(sla|unit)-/, ""));
  });
}

$("sla-panel").addEventListener("submit", (e) => {
  e.preventDefault();
  const targets = {};
  for (const [key, label] of SLA_STAGES) {
    const minutes = fieldMinutes(key);
    if (minutes == null) return setSlaStatus(`${label}: enter a time from 1 minute to 7 days.`, true);
    targets[key] = minutes;
  }
  send({ type: "set_sla", targets });
  setSlaStatus("Saved. Applies to stages that start from now on.");
});

// ---------- Reports ----------

let lastReport = null; // { markdown, query } of the report on screen, for Copy and the exports

const RATING_LABEL = { good: "Good", watch: "Watch", poor: "Poor", "n/a": "No data" };
const dur = (m) => (m == null ? "n/a" : m < 1 ? "under 1 min" : fmtMinutes(m));
const pctText = (v) => (v == null ? "n/a" : `${v}%`);
const day = (ts) => new Date(ts).toISOString().slice(0, 10);

function setReportStatus(text, isError = false) {
  const el = $("report-status");
  el.textContent = text;
  el.className = `report-status ${isError ? "err" : ""}`;
}

function openReportPanel(open) {
  $("report-panel").hidden = !open;
  $("report-toggle").setAttribute("aria-expanded", String(open));
  if (open) {
    if (!$("report-to").value) {
      const today = new Date();
      $("report-to").value = day(today.getTime());
      $("report-from").value = day(today.getTime() - 29 * 86_400_000);
    }
    $("report-panel").scrollIntoView({ behavior: "smooth", block: "start" });
    $("report-weekly").focus({ preventScroll: true });
  }
}

async function runReport(body) {
  const buttons = [$("report-weekly"), $("report-adhoc").querySelector("button")];
  buttons.forEach((b) => (b.disabled = true));
  setReportStatus("Calculating the numbers and writing the summary…");
  try {
    const res = await fetch(`${API}/api/sites/${SITE}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `The report failed (HTTP ${res.status}).`);
    renderReport(data, body);
    setReportStatus("");
  } catch (err) {
    setReportStatus(String(err.message || err), true);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

function deltaNote(prev) {
  return `previous: ${prev}`;
}

function renderReport({ report: r, summary, summary_source, markdown }, query = {}) {
  lastReport = { markdown, query };
  const p = r.period;
  const q = r.previous;
  const tiles = [
    ["Availability", pctText(p.availability_pct), deltaNote(pctText(q.availability_pct)), p.availability_pct != null && p.availability_pct < 99.9],
    ["Repairs opened", p.repairs_opened, `${p.repairs_resolved} resolved, ${p.repairs_still_open} open · ${deltaNote(q.repairs_opened)}`, false],
    ["Mean time to repair", dur(p.mttr_min), `median ${dur(p.median_ttr_min)} · ${deltaNote(dur(q.mttr_min))}`, false],
    ["Part delivery on time", pctText(p.rma_on_time_pct), `${p.rmas_opened} RMAs · ${deltaNote(pctText(q.rma_on_time_pct))}`, p.rma_on_time_pct != null && p.rma_on_time_pct < 70],
    ["SLA breaches", p.repairs_with_sla_breach, `of ${p.repairs_opened} repairs · ${deltaNote(q.repairs_with_sla_breach)}`, p.repairs_with_sla_breach > 0],
  ];
  const maxPart = Math.max(1, ...r.by_part.map((x) => x.repairs));
  const partRows = r.by_part.length
    ? r.by_part
        .map(
          (x) => `<tr><td>${esc(x.part.toUpperCase())}</td>
            <td class="num">${x.repairs}</td>
            <td><span class="bar"><i style="width:${Math.round((x.repairs / maxPart) * 100)}%"></i></span> ${x.share_pct}%</td>
            <td class="num">${x.rma}</td><td class="num">${x.spare}</td><td class="num">${dur(x.mttr_min)}</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="6" class="hint">No repairs in this period.</td></tr>`;
  const slaRows = r.sla
    .map(
      (s) => `<tr><td>${esc(s.label)}</td><td>${esc(s.owner)}</td><td class="num">${s.in_scope}</td>
        <td class="num ${s.breaches ? "bad" : ""}">${s.breaches}</td><td class="num">${pctText(s.breach_pct)}</td></tr>`,
    )
    .join("");
  const vendorRows = r.vendors
    .map(
      (v) => `<tr class="${v.repairs ? "" : "idle"}"><td><b>${esc(v.vendor)}</b></td>
        <td class="num">${v.repairs}</td><td class="num">${v.repairs_per_100_devices ?? "n/a"}</td>
        <td class="num">${v.rmas}</td><td class="num">${v.rmas_on_time}</td><td class="num ${v.rmas_late ? "bad" : ""}">${v.rmas_late}</td>
        <td class="num">${pctText(v.on_time_pct)}</td><td class="num">${dur(v.avg_part_delivery_min)}</td><td class="num">${dur(v.mttr_min)}</td>
        <td><span class="rating ${v.rating === "n/a" ? "na" : v.rating}">${RATING_LABEL[v.rating]}</span></td></tr>`,
    )
    .join("");
  const repairRows = r.repairs.length
    ? r.repairs
        .map(
          (x) => `<tr><td>${esc(x.id)}</td><td>${esc(x.hostname)}</td><td>${esc(x.part.toUpperCase())}</td><td>${esc(x.vendor)}</td>
            <td>${x.path ? esc(x.path) : "n/a"}</td><td>${esc(pretty(x.stage))}</td><td class="num">${dur(x.time_to_repair_min)}</td>
            <td>${x.breached.length ? x.breached.map((b) => `<span class="tag missed">${esc(SLA_SHORT[b] || b)}</span>`).join(" ") : "none"}</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="8" class="hint">No repairs in this period.</td></tr>`;
  const source =
    summary_source === "llm"
      ? "Summary written by Workers AI from the numbers below; every number in it was checked against them."
      : "Summary written in code: the AI was unavailable, or its text contained a number that isn't in the data, so it was not used.";

  $("report-out").hidden = false;
  $("report-out").innerHTML = `
    <div class="report-head">
      <div>
        <h3>${esc(r.site)} ${r.range.kind === "weekly" ? "weekly business review" : "ad-hoc report"}</h3>
        <div class="hint">${esc(r.range.label)} · compared with ${day(r.previous_range.from)} to ${day(r.previous_range.to)} · generated ${dateTime(r.generated_at)}</div>
      </div>
      <div class="report-actions">
        <button type="button" id="report-copy" class="secondary small">Copy as Markdown</button>
        <button type="button" id="report-print" class="secondary small">Print or save as PDF</button>
      </div>
    </div>
    <p class="report-summary">${esc(summary)}</p>
    <p class="hint report-source">${esc(source)}</p>
    <div class="report-export">
      <b>Export</b>
      <button type="button" id="export-csv" class="secondary small">Download CSV</button>
      <button type="button" id="export-sheets" class="secondary small">Copy for Google Sheets</button>
      <a class="btn secondary small" href="https://sheets.new" target="_blank" rel="noopener">Open a new Google Sheet</a>
      <span id="export-status" class="hint" role="status"></span>
      <details class="export-live">
        <summary>Keep a Google Sheet up to date</summary>
        <p class="hint">Paste this formula into a cell of a Google Sheet. Google refreshes it about once an hour, and the weekly report always shows the last 7 days. Anyone who can open the link can read these figures, so use it only with data you are fine sharing.</p>
        <div class="export-live-row">
          <select id="export-section" aria-label="Section to import">
            <option value="vendors">Vendor scorecard</option>
            <option value="summary">Key numbers</option>
            <option value="parts">Repairs by part</option>
            <option value="sla">SLA performance</option>
            <option value="repairs">Repairs in this period</option>
            <option value="all">Whole report</option>
          </select>
          <button type="button" id="export-formula" class="secondary small">Copy formula</button>
        </div>
        <code id="export-formula-text" class="export-formula"></code>
      </details>
      <p class="hint">Exports contain the figures only, not the written summary.</p>
    </div>
    <div class="metrics report-tiles">${tiles
      .map(([label, value, note, bad]) => `<div class="metric ${bad ? "bad" : ""}"><div class="label">${label}</div><div class="value">${esc(value)}</div><div class="note">${esc(note)}</div></div>`)
      .join("")}</div>
    <h4>Repairs by part</h4>
    <div class="table-scroll"><table class="rtable"><tr><th>Part</th><th class="num">Repairs</th><th>Share</th><th class="num">RMA</th><th class="num">Spare</th><th class="num">MTTR</th></tr>${partRows}</table></div>
    <h4>SLA performance</h4>
    <div class="table-scroll"><table class="rtable"><tr><th>SLA</th><th>Owner</th><th class="num">Repairs reaching it</th><th class="num">Breaches</th><th class="num">Breach rate</th></tr>${slaRows}</table></div>
    <h4>Vendor scorecard</h4>
    <div class="table-scroll"><table class="rtable"><tr><th>Vendor</th><th class="num">Repairs</th><th class="num">Per 100 devices</th><th class="num">RMAs</th><th class="num">On time</th><th class="num">Late</th><th class="num">On-time rate</th><th class="num">Avg part delivery</th><th class="num">MTTR</th><th>Rating</th></tr>${vendorRows}</table></div>
    <h4>Repairs in this period</h4>
    <div class="table-scroll"><table class="rtable"><tr><th>Repair</th><th>Device</th><th>Part</th><th>Vendor</th><th>Path</th><th>Status</th><th class="num">Time to repair</th><th>SLA breaches</th></tr>${repairRows}</table></div>
    ${r.repairs_truncated ? `<p class="hint">${r.repairs_truncated} more repairs not shown.</p>` : ""}
    <details class="rules"><summary>How the numbers are calculated</summary><ul>${r.method.map((m) => `<li>${esc(m)}</li>`).join("")}</ul></details>`;
}

// Spreadsheet export: the same figures as the report, from GET /report.csv.
function exportUrl({ section = "all", format = "csv", download = false } = {}) {
  const q = new URLSearchParams();
  const query = lastReport?.query || {};
  if (query.from && query.to) {
    q.set("from", query.from);
    q.set("to", query.to);
  }
  q.set("section", section);
  q.set("format", format);
  if (download) q.set("download", "1");
  return `${API || location.origin}/api/sites/${SITE}/report.csv?${q}`;
}

function setExportStatus(text, isError = false) {
  const el = $("export-status");
  if (!el) return;
  el.textContent = text;
  el.style.color = isError ? "var(--bad)" : "";
  if (text) setTimeout(() => { if (el.textContent === text) el.textContent = ""; }, 4000);
}

async function downloadCsv() {
  try {
    const res = await fetch(exportUrl({ download: true }));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] || `${SITE}-report.csv`;
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setExportStatus(`Downloaded ${name}.`);
  } catch (err) {
    setExportStatus(`The download failed (${err.message || err}).`, true);
  }
}

async function copyForSheets() {
  try {
    const url = exportUrl({ format: "tsv" });
    // Hand the clipboard a promise so the copy still counts as a click in Safari, which blocks writes after an await.
    if (window.ClipboardItem) {
      const blob = fetch(url).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`)))).then((b) => new Blob([b], { type: "text/plain" }));
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
    } else {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await navigator.clipboard.writeText(await res.text());
    }
    setExportStatus("Copied. In a Google Sheet, click cell A1 and paste.");
  } catch (err) {
    setExportStatus(`Copy failed (${err.message || err}). Use Download CSV instead.`, true);
  }
}

function updateFormula() {
  const el = $("export-formula-text");
  if (el) el.textContent = `=IMPORTDATA("${exportUrl({ section: $("export-section").value })}")`;
}

$("report-toggle").addEventListener("click", () => openReportPanel($("report-panel").hidden));
$("report-weekly").addEventListener("click", () => runReport({}));
$("report-adhoc").addEventListener("submit", (e) => {
  e.preventDefault();
  const from = $("report-from").value;
  const to = $("report-to").value;
  if (from > to) return setReportStatus("The end date is before the start date.", true);
  runReport({ from, to });
});
$("report-out").addEventListener("change", (e) => {
  if (e.target.id === "export-section") updateFormula();
});
$("report-out").addEventListener("toggle", (e) => {
  if (e.target.classList?.contains("export-live") && e.target.open) updateFormula();
}, true);
$("report-out").addEventListener("click", async (e) => {
  if (e.target.closest("#report-print")) return window.print();
  if (e.target.closest("#export-csv")) return downloadCsv();
  if (e.target.closest("#export-sheets")) return copyForSheets();
  if (e.target.closest("#export-formula")) {
    updateFormula();
    try {
      await navigator.clipboard.writeText($("export-formula-text").textContent);
      setExportStatus("Formula copied. Paste it into a cell of a Google Sheet.");
    } catch {
      setExportStatus("Copy failed. Select the formula and copy it by hand.", true);
    }
    return;
  }
  const copy = e.target.closest("#report-copy");
  if (!copy || !lastReport) return;
  try {
    await navigator.clipboard.writeText(lastReport.markdown);
    copy.textContent = "Copied";
  } catch {
    copy.textContent = "Copy failed";
  }
  setTimeout(() => (copy.textContent = "Copy as Markdown"), 2000);
});

// ---------- Notifications ----------

const URGENCY_LABEL = { info: "Info", act_soon: "Act soon", escalation: "Escalation", urgent: "Urgent" };
const CHANNEL_LABEL = { chat: "Chat", email: "Email", page: "Page" };
const STATUS_LABEL = { simulated: "simulated", pending: "sending", sent: "sent to Slack", retrying: "retrying", failed: "failed" };

function renderNotifications() {
  $("delivery-mode").textContent =
    state.delivery === "slack"
      ? "Chat and pages post to Slack; email is simulated."
      : "Simulated: each message is routed and logged here. Add a Slack webhook to send chat and pages for real.";
  $("routing-rules").innerHTML =
    "<tr><th>When</th><th>Who</th><th>Channel</th><th>Urgency</th></tr>" +
    state.routing_rules
      .map((r) => `<tr><td>${esc(r.event)}</td><td>${esc(r.audience)}</td><td>${esc(r.channel)}</td><td><span class="urg ${r.urgency}">${URGENCY_LABEL[r.urgency]}</span></td></tr>`)
      .join("");
  const list = state.notifications || [];
  $("notifications").innerHTML = list.length
    ? list
        .map((n) => {
          const chan = n.channel === "page" && n.action === "resolve" ? "Page ✓" : CHANNEL_LABEL[n.channel];
          return `<div class="notif ${n.channel}" title="${esc(n.detail || "")}">
            <span class="when">${time(n.ts)}</span>
            <span class="urg ${n.urgency}">${URGENCY_LABEL[n.urgency]}</span>
            <span class="chan">${chan}</span>
            <span class="msg"><b>${esc(n.audience)}:</b> ${esc(n.message)}</span>
            <span class="status ${n.status}">${STATUS_LABEL[n.status] || n.status}</span>
          </div>`;
        })
        .join("")
    : `<div class="empty">No notifications yet. They appear here as repairs move through the workflow.</div>`;
}

function renderSiteChrome() {
  mountSiteSelect($("site-select"), SITE);
  $("site-chips").innerHTML = (window.SITE_CHIPS[SITE] || [])
    .map(([label, text]) => `<button data-text="${esc(text)}">${esc(label)}</button>`)
    .join("");
  const admin = $("admin-link");
  if (admin) admin.href = `admin.html?site=${SITE}`;
  document.title = `${SITE} · Break-Fix & RMA Agent`;
}
renderSiteChrome();

/** A link from a report email (?report_from=YYYY-MM-DD&report_to=YYYY-MM-DD) opens the report panel and runs that range. */
(function openReportFromLink() {
  const q = new URLSearchParams(location.search);
  const from = q.get("report_from") || "";
  const to = q.get("report_to") || "";
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!ok(from) || !ok(to) || from > to) return;
  $("report-from").value = from;
  $("report-to").value = to;
  openReportPanel(true);
  runReport({ from, to });
})();

function renderAll() {
  $("site-name").textContent = state.site;
  renderMessages();
  renderMetrics();
  renderRepairs();
  renderNotifications();
  renderRacks();
  renderClassFilter();
  renderSpares();
}

// ---------- Events ----------

$("chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("chat-input").value.trim();
  if (!text) return;
  send({ type: "chat", text });
  $("chat-input").value = "";
});

$("chips").addEventListener("click", (e) => {
  const text = e.target.closest("button")?.dataset.text;
  if (text) send({ type: "chat", text });
});

document.body.addEventListener("click", (e) => {
  const action = e.target.closest("button[data-event]");
  if (action) {
    action.disabled = true;
    send({ type: "action", repairId: action.dataset.repair, event: action.dataset.event });
  }
  const locate = e.target.closest("[data-locate]");
  if (locate) {
    locateDevice(locate.dataset.locate);
    return;
  }
  const node = e.target.closest("[data-host]");
  if (node) {
    $("chat-input").value = `${node.dataset.host} `;
    $("chat-input").focus();
  }
});

$("reset").addEventListener("click", async () => {
  if (!confirm("Reset the demo site? Open repairs and chat history will be cleared. Your SLA settings are kept.")) return;
  await fetch(`${API}/api/sites/${SITE}/reset`, { method: "POST" });
});

// Tick the SLA countdowns between server updates.
setInterval(() => {
  if (!state) return;
  document.querySelectorAll(".sla[data-deadline]").forEach((el) => {
    const left = Number(el.dataset.deadline) - (Date.now() + clockOffset);
    el.textContent = left > 0 ? `${el.dataset.name} SLA: ${countdown(left)} left` : `${el.dataset.name} SLA: due now`;
  });
}, 1000);

connect();

// ---------- Email the report ----------
// POST /api/sites/:site/email-reports. The Worker decides whether the address must confirm first.
(() => {
  const form = $("email-form");
  if (!form) return;
  let browserZone;
  try {
    browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {}
  // Only offer the browser's zone if the Worker will accept it: it validates against Intl, so any real zone is fine.
  fillScheduleSelects($("email-day"), $("email-hour"), $("email-tz"), { d: 1, h: 8, z: browserZone || "UTC", extraZone: browserZone });
  if (browserZone) $("email-tz").value = browserZone;

  const status = (text, isError = false) => {
    const el = $("email-status");
    el.textContent = text;
    el.style.color = isError ? "var(--bad)" : "";
  };
  const sync = () => {
    const weekly = $("email-weekly").checked;
    $("email-schedule").hidden = !weekly;
    $("email-now-wrap").hidden = !weekly;
    $("email-submit").textContent = weekly ? "Save and send" : "Send report";
  };
  $("email-weekly").addEventListener("change", sync);
  sync();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = $("email-to").value.trim();
    if (!email || !$("email-to").checkValidity()) return status("Enter a valid email address.", true);
    const weekly = $("email-weekly").checked;
    const button = $("email-submit");
    button.disabled = true;
    status("Working on it…");
    try {
      const res = await fetch(`${API || location.origin}/api/sites/${SITE}/email-reports`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          weekly,
          send_now: weekly ? $("email-now").checked : true,
          day: Number($("email-day").value),
          hour: Number($("email-hour").value),
          tz: $("email-tz").value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      status(data.message || "Done.");
    } catch (err) {
      status(err.message || String(err), true);
    } finally {
      button.disabled = false;
    }
  });
})();
