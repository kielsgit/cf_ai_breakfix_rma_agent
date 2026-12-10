// Chat UI for the Break-Fix & RMA Agent. Plain JavaScript, no build step.
// Real-time: one WebSocket to the site's Durable Object; every change is pushed to all viewers.
const API = (window.AGENT_API || "").replace(/\/$/, "");
const SITE = (window.AGENT_SITE || "SEA04").toUpperCase();
const WS_URL = (API || location.origin).replace(/^http/, "ws") + `/api/sites/${SITE}/ws`;

const $ = (id) => document.getElementById(id);
let ws = null;
let state = null;
let clockOffset = 0; // server time minus browser time, for SLA countdowns
let retry = 0;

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
    } else if (msg.type === "message") {
      removeThinking();
      appendMessage(msg.message);
      if (msg.message.role === "user") showThinking();
    }
  };
}

function send(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

// ---------- Chat ----------

function appendMessage(m) {
  const box = $("messages");
  const div = document.createElement("div");
  div.className = `msg ${m.kind === "step" ? "step" : m.role}`;
  div.innerHTML = `${esc(m.content)}<span class="ts">${m.kind === "step" ? "workflow · " : ""}${time(m.ts)}</span>`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function showThinking() {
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
}

// ---------- Dashboard ----------

function renderMetrics() {
  const m = state.metrics;
  const tiles = [
    ["Availability", `${m.availability_pct}%`, `${m.assets_out} of ${m.assets_total} servers out`, m.assets_out > 0],
    ["Open repairs", m.open_repairs, "in the workflow", false],
    ["MTTR (30 days)", m.mttr_30d, "resolved repairs", false],
    ["Vendor SLA breaches", m.sla_breaches_open, "on open RMAs", m.sla_breaches_open > 0],
  ];
  $("metrics").innerHTML = tiles
    .map(([label, value, note, bad]) => `<div class="metric ${bad ? "bad" : ""}"><div class="label">${label}</div><div class="value">${esc(value)}</div><div class="note">${note}</div></div>`)
    .join("");
}

function slaText(r) {
  if (!r.sla) return "";
  if (r.sla.breached) return `<span class="sla bad">Vendor SLA breached</span>`;
  if (r.stage !== "awaiting_part") return `<span class="sla ok">Part arrived within SLA</span>`;
  const left = Math.max(0, r.sla.deadline - (Date.now() + clockOffset));
  const mm = Math.floor(left / 60000);
  const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
  return `<span class="sla ok" data-deadline="${r.sla.deadline}">Vendor SLA: ${mm}:${ss} left</span>`;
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
          return `<div class="repair ${r.sla && r.sla.breached ? "breached" : ""}">
            <div class="repair-head">
              <div><b>${r.id}</b> ${esc(r.hostname)}
                <span class="tag">${r.part.toUpperCase()}</span>
                <span class="tag stage">${pretty(r.stage)}</span>
                ${r.path ? `<span class="tag ${r.path}">${r.path === "rma" ? `RMA ${esc(r.rma_number)}` : "on-site spare"}</span>` : ""}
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
  $("closed-repairs").innerHTML = closed
    .map((r) => `<div><span class="outcome ${r.stage}">${pretty(r.stage)}</span><b>${r.id}</b> ${esc(r.hostname)} · ${r.part.toUpperCase()} · ${dateTime(r.closed_at)}</div>`)
    .join("");
}

function renderRacks() {
  const racks = {};
  state.assets.forEach((a) => (racks[a.rack] ||= []).push(a));
  $("racks").innerHTML = Object.entries(racks)
    .map(([rack, assets]) => `<div class="rack"><div class="rack-title">Rack ${rack}</div>${assets
      .slice()
      .reverse()
      .map((a) => `<button class="node ${a.status} ${a.height > 2 ? "gpu" : ""}" data-host="${esc(a.hostname)}" title="${esc(a.vendor)} ${esc(a.model)} · ${esc(a.serial)} · warranty to ${esc(a.warranty_end)}">U${a.u} ${a.height > 2 ? "GPU" : ""}</button>`)
      .join("")}</div>`)
    .join("");
}

function renderSpares() {
  $("spares").innerHTML = Object.entries(state.spares)
    .map(([part, qty]) => `<tr class="${qty === 0 ? "zero" : ""}"><td>${part.toUpperCase()}</td><td>${qty}</td></tr>`)
    .join("");
}

function renderAll() {
  $("site-name").textContent = state.site;
  renderMessages();
  renderMetrics();
  renderRepairs();
  renderRacks();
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
  const node = e.target.closest("button[data-host]");
  if (node) {
    $("chat-input").value = `${node.dataset.host} `;
    $("chat-input").focus();
  }
});

$("reset").addEventListener("click", async () => {
  if (!confirm("Reset the demo site? Open repairs and chat history will be cleared.")) return;
  await fetch(`${API}/api/sites/${SITE}/reset`, { method: "POST" });
});

// Tick the SLA countdowns between server updates.
setInterval(() => {
  if (!state) return;
  document.querySelectorAll(".sla[data-deadline]").forEach((el) => {
    const left = Math.max(0, Number(el.dataset.deadline) - (Date.now() + clockOffset));
    const mm = Math.floor(left / 60000);
    const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
    el.textContent = left > 0 ? `Vendor SLA: ${mm}:${ss} left` : "Vendor SLA: due now";
  });
}, 1000);

connect();
