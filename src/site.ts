// SiteAgent: one Durable Object per data center site.
// It is the memory and state of the agent (SQLite): DCIM asset records, spares, repairs with their
// audit trail, and chat history. It also hosts the real-time chat over WebSockets and starts and
// signals the repair Workflows.
import { DurableObject } from "cloudflare:workers";
import { checkLimit, chatRules, longestWindow, REPORT_RULES, waitText, type Rule } from "./ratelimit";
import { DEMO_LAYOUT_VERSION, seedHistoryFor, seedSparesFor, seedAssets } from "./data";
import { importDcim } from "./dcim";
import { rackUnitsFor } from "./sites";
import { answerFromFacts, extractIntent, writeReportSummary, type ChatTurn, type Intent } from "./llm";
import { adhocRange, buildReport, reportFacts, reportMarkdown, templateSummary, weeklyRange } from "./report";
import { confirmationEmail, friendlyMailError, mailMode, normalizeEmail, reportEmail, sendMail, type MailEnv } from "./email";
import { describeSchedule, formatLocal, nextWeeklyRun, parseDay, planAfterSend, validHour, validTimeZone } from "./schedule";
import { ROUTING_RULES, isCriticalAsset, route, warningTime, type Channel, type NotifyEvent, type Urgency } from "./notify";
import {
  OPEN_STAGES,
  SLA_SHORT,
  SLA_STAGES,
  activeAssets,
  availabilityPct,
  breachedStages,
  defaultSlaTargets,
  isSlaStage,
  validSlaMinutes,
  findAsset,
  formatMinutes,
  guessPart,
  inWarranty,
  KIND_LABELS,
  parseAssetRef,
  mttrMinutes,
  pickRepairForEvent,
  pickRepairForNote,
  stageSla,
  type Asset,
  type PartType,
  type Repair,
  type RepairStage,
  type SlaStage,
  type SlaTargets,
  type StepEvent,
} from "./logic";

export interface RepairParams {
  site: string;
  repairId: string;
}

interface ChatMessage {
  id: number;
  ts: number;
  role: "user" | "assistant";
  kind: "chat" | "step";
  content: string;
}

interface NotificationRow {
  id: number;
  ts: number;
  repair_id: string;
  event: NotifyEvent;
  channel: Channel;
  audience: string;
  urgency: Urgency;
  message: string;
  action: string | null;
  status: "simulated" | "pending" | "sent" | "retrying" | "failed";
  attempts: number;
  next_attempt_at: number | null;
  detail: string | null;
}

const MAX_DELIVERY_ATTEMPTS = 3;

// Emailed reports: limits that keep a public form from being used to send mail to strangers.
const DAY_MS = 86_400_000;
const MAX_RECIPIENTS = 100;
const PUBLIC_DAILY_EMAIL_CAP = 40; // report and confirmation emails requested through the public form, per day
const PER_ADDRESS_DAILY_REPORTS = 3;
const CONFIRM_COOLDOWN_MS = 3_600_000; // one confirmation email per address per hour
const PENDING_TTL_MS = 7 * DAY_MS; // unconfirmed addresses are dropped after a week
const EMAIL_LOG_KEEP = 300;

interface RecipientRow {
  id: number;
  email: string;
  token: string;
  verified: number;
  weekly_enabled: number;
  day: number;
  hour: number;
  tz: string;
  pending: string | null;
  source: string;
  created_at: number;
  confirmation_sent_at: number | null;
  next_run_at: number | null;
  last_sent_at: number | null;
  last_status: string | null;
  last_error: string | null;
  attempts: number;
}

interface PendingIntent {
  weekly: boolean;
  day: number;
  hour: number;
  tz: string;
  send_now: boolean;
}

interface RepairEvent {
  repair_id: string;
  ts: number;
  message: string;
}

const VENDOR_RMA_PREFIX: Record<string, string> = { Cloudflare: "CF", Dell: "DL", Supermicro: "SM", NVIDIA: "NV", Arista: "AR", Lantronix: "LX", Raritan: "RX" };

const HELP =
  "Report a failure with the hostname (for example sea04-r12-u18) or rack and U, plus the symptom. " +
  "Then tell me when an RMA part arrives, when the part is replaced, and whether validation passed. " +
  "You can also ask about availability, open repairs, spares, or SLAs.";

export class SiteAgent extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  // ---------- Storage ----------

  private migrate() {
    const ddl = [
      `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
      `CREATE TABLE IF NOT EXISTS assets (serial TEXT PRIMARY KEY, hostname TEXT UNIQUE, rack INTEGER, u INTEGER,
        height INTEGER, model TEXT, vendor TEXT, status TEXT, warranty_end TEXT, name TEXT, ip TEXT)`,
      `CREATE TABLE IF NOT EXISTS spares (part TEXT PRIMARY KEY, qty INTEGER)`,
      `CREATE TABLE IF NOT EXISTS repairs (id TEXT PRIMARY KEY, workflow_id TEXT, serial TEXT, hostname TEXT,
        symptom TEXT, part TEXT, stage TEXT, path TEXT, rma_number TEXT, rma_opened_at INTEGER,
        sla_breached INTEGER DEFAULT 0, attempts INTEGER DEFAULT 1, opened_at INTEGER, closed_at INTEGER,
        breached_stages TEXT DEFAULT '', stage_started_at INTEGER, stage_sla_minutes INTEGER)`,
      `CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, repair_id TEXT, ts INTEGER, message TEXT)`,
      `CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, role TEXT, kind TEXT, content TEXT)`,
      `CREATE TABLE IF NOT EXISTS sla (stage TEXT PRIMARY KEY, minutes INTEGER)`,
      // Emailed reports. Not dropped by "Reset demo": the administrator's list survives a reset, like the SLA settings.
      `CREATE TABLE IF NOT EXISTS email_recipients (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, token TEXT,
        verified INTEGER DEFAULT 0, weekly_enabled INTEGER DEFAULT 0, day INTEGER DEFAULT 1, hour INTEGER DEFAULT 8, tz TEXT DEFAULT 'UTC',
        pending TEXT, source TEXT, created_at INTEGER, confirmation_sent_at INTEGER, next_run_at INTEGER,
        last_sent_at INTEGER, last_status TEXT, last_error TEXT, attempts INTEGER DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS email_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, recipient TEXT, kind TEXT, status TEXT, detail TEXT, via TEXT)`,
      // Calls that cost Workers AI neurons, for the per-site rate limit. Not dropped by "Reset demo", or a reset would be a way around it.
      `CREATE TABLE IF NOT EXISTS rate_events (bucket TEXT NOT NULL, ts INTEGER NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS rate_events_bucket ON rate_events (bucket, ts)`,
      // Outbox: every notification is written here first, then delivered; failed deliveries retry from the alarm.
      `CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, repair_id TEXT, event TEXT,
        channel TEXT, audience TEXT, urgency TEXT, message TEXT, action TEXT, status TEXT, attempts INTEGER DEFAULT 0,
        next_attempt_at INTEGER, detail TEXT)`,
    ];
    for (const q of ddl) this.sql.exec(q);
    // Columns added after the first release; ignore the error if a column already exists.
    for (const col of [`breached_stages TEXT DEFAULT ''`, `stage_started_at INTEGER`, `stage_sla_minutes INTEGER`, `warned_stage_at INTEGER`, `part_received_at INTEGER`]) {
      try {
        this.sql.exec(`ALTER TABLE repairs ADD COLUMN ${col}`);
      } catch {
        /* column already exists */
      }
    }
    for (const col of [`name TEXT`, `ip TEXT`, `kind TEXT`, `row TEXT`]) {
      try {
        this.sql.exec(`ALTER TABLE assets ADD COLUMN ${col}`);
      } catch {
        /* column already exists */
      }
    }
  }

  /** Default SLA targets on first use. Kept across demo resets so your settings stick. */
  private ensureSla() {
    const n = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM sla`).toArray()[0]?.n ?? 0;
    if (n > 0) return;
    const defaults = defaultSlaTargets(Number(this.env.RMA_SLA_MINUTES) || 5);
    for (const stage of SLA_STAGES) this.sql.exec(`INSERT INTO sla (stage, minutes) VALUES (?, ?)`, stage, defaults[stage]);
  }

  private slaTargets(): SlaTargets {
    const rows = this.sql.exec<{ stage: string; minutes: number }>(`SELECT stage, minutes FROM sla`).toArray();
    const defaults = defaultSlaTargets(Number(this.env.RMA_SLA_MINUTES) || 5);
    const out = { ...defaults };
    for (const r of rows) if (isSlaStage(r.stage)) out[r.stage] = r.minutes;
    return out;
  }

  private meta(key: string): string | null {
    const row = this.sql.exec<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0];
    return row ? row.value : null;
  }

  private setMeta(key: string, value: string | null) {
    if (value == null) this.sql.exec(`DELETE FROM meta WHERE key = ?`, key);
    else this.sql.exec(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
  }

  /** Seeds the mock site on first use. */
  private ensureSeeded(site: string) {
    this.ensureSla();
    if (this.meta("site")) {
      this.upgradeDemoLayout(site);
      return;
    }
    const now = Date.now();
    const assets = seedAssets(site);
    for (const a of assets) this.insertAsset(a);
    for (const [part, qty] of Object.entries(seedSparesFor(site))) this.sql.exec(`INSERT INTO spares VALUES (?, ?)`, part, qty);
    const n = this.seedHistory(site, assets, now);
    this.setMeta("site", site.toUpperCase());
    this.setMeta("repair_seq", String(n));
    this.setMeta("dcim_source", "Mock dcTrack export");
    this.setMeta("dcim_synced_at", String(now));
    this.setMeta("dcim_layout", DEMO_LAYOUT_VERSION);
  }

  /** Writes the demo repair history for the current layout. Returns how many repairs it wrote. */
  private seedHistory(site: string, assets: Asset[], now: number): number {
    let n = 0;
    for (const h of seedHistoryFor(site)) {
      const a = assets.find((x) => x.hostname === h.host(site.toLowerCase()));
      if (!a) continue;
      const id = `R-${String(++n).padStart(4, "0")}`;
      const opened = now - h.daysAgo * 86_400_000;
      const closed = opened + Math.round(h.hours * 3_600_000);
      const rma = h.path === "rma" ? `${VENDOR_RMA_PREFIX[a.vendor] ?? "RMA"}-${40000 + n * 1373}` : null;
      this.sql.exec(
        `INSERT INTO repairs (id, workflow_id, serial, hostname, symptom, part, stage, path, rma_number, rma_opened_at, part_received_at, sla_breached, breached_stages, attempts, opened_at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'resolved', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        id, `seed-${id}`, a.serial, a.hostname, h.symptom, h.part, h.path, rma, rma ? opened : null,
        rma && h.partHours != null ? opened + Math.round(h.partHours * 3_600_000) : null,
        h.missedPartSla ? 1 : 0, h.missedPartSla ? "awaiting_part" : "", opened, closed,
      );
      this.logEvent(id, `Repair opened: ${h.symptom}`, opened);
      if (rma) this.logEvent(id, `Opened vendor RMA ${rma} with ${a.vendor}`, opened + 600_000);
      if (h.missedPartSla) this.logEvent(id, `Part delivery SLA breached on RMA ${rma}. Escalated to vendor account team.`, opened + 4 * 3_600_000);
      if (rma && h.partHours != null) this.logEvent(id, "RMA part received on site", opened + Math.round(h.partHours * 3_600_000));
      this.logEvent(id, `Resolved; ${a.hostname} back in service`, closed);
    }
    return n;
  }

  /**
   * Demo sites created with an older mock layout get the current one, as long as their records still
   * come from the mock export (never overwrite an import) and no repair is open. Repair history,
   * events, and notifications are replaced with history that matches the new layout; SLA settings,
   * spares, and chat stay.
   */
  private upgradeDemoLayout(site: string) {
    if (this.meta("dcim_layout") === DEMO_LAYOUT_VERSION) return;
    if ((this.meta("dcim_source") ?? "Mock dcTrack export") !== "Mock dcTrack export") return;
    if (this.openRepairs().length) return; // Reset demo (or closing the repairs) picks it up later
    this.sql.exec(`DELETE FROM assets`);
    const assets = seedAssets(site);
    for (const a of assets) this.insertAsset(a);
    for (const t of ["repairs", "events", "notifications"]) this.sql.exec(`DELETE FROM ${t}`);
    this.setMeta("repair_seq", String(this.seedHistory(site, assets, Date.now())));
    this.setMeta("dcim_source", "Mock dcTrack export");
    this.setMeta("dcim_synced_at", String(Date.now()));
    this.setMeta("dcim_layout", DEMO_LAYOUT_VERSION);
  }

  private insertAsset(a: Asset) {
    this.sql.exec(
      `INSERT INTO assets (serial, hostname, rack, u, height, model, vendor, status, warranty_end, name, ip, kind, row) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.serial, a.hostname || null, a.rack, a.u, a.height, a.model, a.vendor, a.status, a.warranty_end, a.name, a.ip, a.kind, a.row || null,
    );
  }

  private assets(): Asset[] {
    const rows = this.sql.exec(`SELECT * FROM assets ORDER BY rack, u`).toArray() as unknown as (Asset & { hostname: string | null; kind: Asset["kind"] | null; name: string | null; row: string | null })[];
    // Records from before Class, Name, and IP were tracked get safe defaults until the next import or reset.
    return rows.map((a) => ({
      ...a,
      hostname: a.hostname ?? "",
      row: a.row ?? "",
      name: a.name ?? (a.hostname ?? a.serial).toUpperCase(),
      kind: a.kind ?? (/H100|A100|GPU/i.test(a.model) ? "gpu" : "compute"),
    }));
  }

  private repairs(): Repair[] {
    return this.sql.exec(`SELECT * FROM repairs ORDER BY opened_at DESC`).toArray() as unknown as Repair[];
  }

  private repair(id: string): Repair {
    const r = this.sql.exec(`SELECT * FROM repairs WHERE id = ?`, id).toArray()[0] as unknown as Repair | undefined;
    if (!r) throw new Error(`Unknown repair ${id}`);
    return r;
  }

  private openRepairs(): Repair[] {
    return this.repairs().filter((r) => OPEN_STAGES.includes(r.stage));
  }

  private spares(): Record<string, number> {
    const rows = this.sql.exec<{ part: string; qty: number }>(`SELECT part, qty FROM spares`).toArray();
    return Object.fromEntries(rows.map((r) => [r.part, r.qty]));
  }

  private logEvent(repairId: string, message: string, ts = Date.now()) {
    this.sql.exec(`INSERT INTO events (repair_id, ts, message) VALUES (?, ?, ?)`, repairId, ts, message);
  }

  /** Moves a repair to a stage and starts that stage's SLA clock with the current target. */
  private setStage(repairId: string, stage: RepairStage) {
    const minutes = isSlaStage(stage) ? this.slaTargets()[stage] : null;
    this.sql.exec(
      `UPDATE repairs SET stage = ?, stage_started_at = ?, stage_sla_minutes = ? WHERE id = ?`,
      stage, Date.now(), minutes, repairId,
    );
    void this.scheduleAlarm(); // the 75% warning for this stage
  }

  private setAssetStatus(serial: string, status: Asset["status"]) {
    this.sql.exec(`UPDATE assets SET status = ? WHERE serial = ?`, status, serial);
  }

  // ---------- State for the UI ----------

  getState(site: string) {
    this.ensureSeeded(site);
    const now = Date.now();
    const assets = this.assets();
    const repairs = this.repairs();
    const open = repairs.filter((r) => OPEN_STAGES.includes(r.stage));
    const recent = repairs.filter((r) => !OPEN_STAGES.includes(r.stage)).slice(0, 6);
    const shown = [...open, ...recent];
    const events = shown.length
      ? (this.sql
          .exec(`SELECT repair_id, ts, message FROM events WHERE repair_id IN (${shown.map(() => "?").join(",")}) ORDER BY ts`, ...shown.map((r) => r.id))
          .toArray() as unknown as RepairEvent[])
      : [];
    return {
      site: this.meta("site"),
      now,
      sla_targets: this.slaTargets(),
      metrics: {
        availability_pct: availabilityPct(assets),
        assets_total: activeAssets(assets).length,
        assets_out: activeAssets(assets).filter((a) => a.status === "in_repair" || a.status === "down").length,
        open_repairs: open.length,
        mttr_30d: formatMinutes(mttrMinutes(repairs, now)),
        sla_breaches_open: open.filter((r) => stageSla(r, now)?.breached || breachedStages(r).length > 0).length,
      },
      spares: this.spares(),
      assets,
      repairs: shown.map((r) => ({
        ...r,
        sla: stageSla(r, now),
        breached: breachedStages(r),
        events: events.filter((e) => e.repair_id === r.id).map(({ ts, message }) => ({ ts, message })),
      })),
      messages: (this.sql.exec(`SELECT * FROM messages ORDER BY id DESC LIMIT 40`).toArray() as unknown as ChatMessage[]).reverse(),
      notifications: this.sql.exec(`SELECT * FROM notifications ORDER BY id DESC LIMIT 25`).toArray() as unknown as NotificationRow[],
      routing_rules: ROUTING_RULES,
      dcim: { source: this.meta("dcim_source"), synced_at: Number(this.meta("dcim_synced_at")) || null, rack_units: rackUnitsFor(this.meta("site") ?? "") },
      delivery: this.slackUrl() ? "slack" : "simulated",
    };
  }

  /** Facts computed in code, handed to the LLM so its answers can only restate them. */
  private facts(site: string): string {
    const s = this.getState(site);
    const lines = [
      `Site ${s.site}: availability ${s.metrics.availability_pct}% (${s.metrics.assets_out} of ${s.metrics.assets_total} devices out of service).`,
      `Open repairs: ${s.metrics.open_repairs}. Open repairs with an SLA breach: ${s.metrics.sla_breaches_open}. MTTR over 30 days: ${s.metrics.mttr_30d}.`,
      `Spares on site: ${Object.entries(s.spares).map(([p, q]) => `${p} ${q}`).join(", ")}.`,
      `SLA targets: ${SLA_STAGES.map((st) => `${SLA_SHORT[st].toLowerCase()} ${formatMinutes(s.sla_targets[st])}`).join(", ")}.`,
    ];
    for (const r of s.repairs.filter((x) => OPEN_STAGES.includes(x.stage))) {
      const sla = r.sla
        ? r.sla.breached
          ? `, ${SLA_SHORT[r.sla.stage].toLowerCase()} SLA BREACHED`
          : `, ${Math.ceil(r.sla.remaining_ms / 60000)} min left on ${SLA_SHORT[r.sla.stage].toLowerCase()} SLA`
        : "";
      lines.push(`${r.id}: ${r.hostname}, ${r.part}, stage ${r.stage}${r.rma_number ? `, RMA ${r.rma_number}` : ""}${sla}.`);
      const notes = this.sql
        .exec<{ ts: number; message: string }>(`SELECT ts, message FROM events WHERE repair_id = ? AND message LIKE 'Engineer note: %' ORDER BY id DESC LIMIT 3`, r.id)
        .toArray()
        .reverse();
      for (const n of notes) lines.push(`${r.id} note from the engineer: ${n.message.replace(/^Engineer note: /, "")}`);
    }
    return lines.join("\n");
  }

  // ---------- Real-time chat (WebSockets, hibernation API) ----------

  async fetch(request: Request): Promise<Response> {
    const site = new URL(request.url).searchParams.get("site") ?? "SEA04";
    this.ensureSeeded(site);
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ site });
    server.send(JSON.stringify({ type: "state", state: this.getState(site) }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const { site } = ws.deserializeAttachment() as { site: string };
    let msg: { type?: string; text?: string; repairId?: string; event?: StepEvent; targets?: Record<string, unknown> };
    try {
      msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
    } catch {
      return;
    }
    if (msg.type === "chat" && msg.text?.trim()) {
      const res = await this.chatRequest(site, msg.text.trim().slice(0, 1000));
      // Over the limit: tell only the sender. Nothing is stored or shown to the other people watching the site.
      if (res.limited) ws.send(JSON.stringify({ type: "limited", message: res.reply, retry_after_s: res.retry_after_s }));
    }
    if (msg.type === "set_sla" && msg.targets) {
      const result = this.setSlaTargets(site, msg.targets);
      if (!result.ok) ws.send(JSON.stringify({ type: "error", error: result.error }));
    }
    if (msg.type === "action" && msg.repairId && msg.event) {
      let reply: string;
      try {
        reply = await this.sendStepEvent(site, msg.event, msg.repairId);
      } catch (err) {
        console.error("action failed:", String(err));
        reply = `Couldn't record that on ${msg.repairId} (${String(err).replace(/^Error:\s*/, "").slice(0, 160)}).`;
      }
      this.say(reply, "step");
      this.broadcastState(site);
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, "closing");
    } catch {
      /* already closed */
    }
  }

  private broadcast(payload: unknown) {
    const text = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        /* socket gone */
      }
    }
  }

  private broadcastState(site: string) {
    this.broadcast({ type: "state", state: this.getState(site) });
  }

  private say(content: string, kind: "chat" | "step" = "chat", role: "user" | "assistant" = "assistant") {
    const ts = Date.now();
    this.sql.exec(`INSERT INTO messages (ts, role, kind, content) VALUES (?, ?, ?, ?)`, ts, role, kind, content);
    this.broadcast({ type: "message", message: { ts, role, kind, content } });
  }

  private history(): ChatTurn[] {
    const rows = this.sql
      .exec(`SELECT role, content FROM messages WHERE kind = 'chat' ORDER BY id DESC LIMIT 6`)
      .toArray() as unknown as ChatTurn[];
    return rows.reverse();
  }

  // ---------- DCIM import ----------

  /**
   * Replaces the site's asset records with a dcTrack-style export, after validating it.
   * Refused while repairs are open, so no repair loses the record it points to.
   */
  async importDcimExport(site: string, items: unknown, source = "dcTrack export") {
    this.ensureSeeded(site);
    const open = this.openRepairs();
    if (open.length) return { ok: false as const, errors: [`Close or cancel open repairs first (${open.map((r) => r.id).join(", ")}).`] };
    const { assets, errors } = importDcim(items, site, rackUnitsFor(site));
    if (errors.length) return { ok: false as const, errors: errors.slice(0, 25) };
    this.sql.exec(`DELETE FROM assets`);
    for (const a of assets) this.insertAsset(a);
    const now = Date.now();
    this.setMeta("dcim_source", source.slice(0, 80));
    this.setMeta("dcim_synced_at", String(now));
    const racks = [...new Set(assets.map((a) => a.rack))].sort((a, b) => a - b);
    this.say(`DCIM records updated from ${source}: ${assets.length} devices in ${racks.length} cabinets.`, "step");
    this.broadcastState(site);
    return { ok: true as const, imported: assets.length, cabinets: racks };
  }

  // ---------- Notifications ----------

  private slackUrl(): string | null {
    const url = (this.env as Env & { SLACK_WEBHOOK_URL?: string }).SLACK_WEBHOOK_URL;
    // HTTPS only; plain http is allowed for localhost so delivery can be tested in local dev.
    return url && (url.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) ? url : null;
  }

  /** Routes an event, writes each delivery to the outbox, then sends it. */
  private async notify(site: string, repairId: string, event: NotifyEvent, extra: { stage?: SlaStage; minutesLeft?: number } = {}) {
    const r = this.repair(repairId);
    const asset = this.assets().find((a) => a.serial === r.serial);
    const paged = (this.sql.exec(`SELECT COUNT(*) AS n FROM notifications WHERE repair_id = ? AND channel = 'page' AND action = 'trigger'`, repairId).toArray()[0] as { n: number }).n > 0;
    const deliveries = route(event, {
      site: site.toUpperCase(),
      repairId,
      hostname: r.hostname,
      part: r.part,
      vendor: asset?.vendor ?? "Vendor",
      critical: isCriticalAsset(asset?.kind ?? "compute"),
      kindLabel: KIND_LABELS[asset?.kind ?? "compute"],
      rma: r.rma_number,
      stage: extra.stage,
      minutesLeft: extra.minutesLeft,
      slaText: formatMinutes(r.stage_sla_minutes),
      paged,
    });
    const now = Date.now();
    const ids: number[] = [];
    for (const d of deliveries) {
      const row = this.sql
        .exec<{ id: number }>(
          `INSERT INTO notifications (ts, repair_id, event, channel, audience, urgency, message, action, status, attempts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0) RETURNING id`,
          now, repairId, event, d.channel, d.audience, d.urgency, d.message, d.action ?? null,
        )
        .toArray()[0];
      ids.push(row.id);
    }
    for (const id of ids) await this.deliver(id);
  }

  /**
   * Sends one notification. Without a Slack webhook everything is simulated and logged.
   * With SLACK_WEBHOOK_URL set (a Worker secret), chat messages and pages are posted to Slack;
   * email stays simulated. Failures retry up to 3 times from the alarm, without blocking the repair.
   */
  private async deliver(id: number) {
    const n = this.sql.exec(`SELECT * FROM notifications WHERE id = ?`, id).toArray()[0] as unknown as NotificationRow | undefined;
    if (!n) return;
    const url = this.slackUrl();
    if (!url || n.channel === "email") {
      this.sql.exec(`UPDATE notifications SET status = 'simulated', attempts = attempts + 1 WHERE id = ?`, id);
      return;
    }
    const icon: Record<Urgency, string> = { info: ":information_source:", act_soon: ":hourglass_flowing_sand:", escalation: ":warning:", urgent: ":rotating_light:" };
    const label = n.channel === "page" ? (n.action === "resolve" ? "PAGE RESOLVED" : "PAGE") : n.urgency.replace("_", " ").toUpperCase();
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `${icon[n.urgency]} *${label}* to ${n.audience}\n${n.message}` }),
      });
      if (!res.ok) throw new Error(`Slack returned HTTP ${res.status}`);
      this.sql.exec(`UPDATE notifications SET status = 'sent', attempts = attempts + 1, detail = 'Slack' WHERE id = ?`, id);
    } catch (err) {
      const attempts = n.attempts + 1;
      const failed = attempts >= MAX_DELIVERY_ATTEMPTS;
      this.sql.exec(
        `UPDATE notifications SET status = ?, attempts = ?, next_attempt_at = ?, detail = ? WHERE id = ?`,
        failed ? "failed" : "retrying", attempts, failed ? null : Date.now() + 30_000 * attempts, String(err).slice(0, 200), id,
      );
      if (!failed) void this.scheduleAlarm();
    }
  }

  /** One alarm per site: the next 75% warning or delivery retry, whichever comes first. */
  private async scheduleAlarm() {
    const now = Date.now();
    let next = Infinity;
    for (const r of this.openRepairs()) {
      if (!isSlaStage(r.stage) || r.stage_started_at == null || r.stage_sla_minutes == null) continue;
      if (r.warned_stage_at === r.stage_started_at) continue;
      const deadline = r.stage_started_at + r.stage_sla_minutes * 60_000;
      if (now >= deadline) continue; // too late to warn; the workflow handles the breach
      next = Math.min(next, warningTime(r.stage_started_at, r.stage_sla_minutes));
    }
    const retry = this.sql.exec<{ t: number | null }>(`SELECT MIN(next_attempt_at) AS t FROM notifications WHERE status = 'retrying'`).toArray()[0]?.t;
    if (retry != null) next = Math.min(next, retry);
    const nextReport = this.sql
      .exec<{ t: number | null }>(`SELECT MIN(next_run_at) AS t FROM email_recipients WHERE verified = 1 AND weekly_enabled = 1 AND next_run_at IS NOT NULL`)
      .toArray()[0]?.t;
    if (nextReport != null) next = Math.min(next, nextReport);
    if (next === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(next, now + 100));
  }

  /** Durable Object alarm: sends due 75% warnings and retries failed deliveries. */
  async alarm() {
    const site = this.meta("site");
    if (!site) return;
    const now = Date.now();
    for (const r of this.openRepairs()) {
      if (!isSlaStage(r.stage) || r.stage_started_at == null || r.stage_sla_minutes == null) continue;
      if (r.warned_stage_at === r.stage_started_at) continue;
      const deadline = r.stage_started_at + r.stage_sla_minutes * 60_000;
      if (now < warningTime(r.stage_started_at, r.stage_sla_minutes)) continue;
      this.sql.exec(`UPDATE repairs SET warned_stage_at = ? WHERE id = ?`, r.stage_started_at, r.id);
      if (now >= deadline) continue; // already breached; no point warning
      const minutesLeft = Math.max(1, Math.ceil((deadline - now) / 60_000));
      this.logEvent(r.id, `75% of the ${SLA_SHORT[r.stage].toLowerCase()} SLA used: ${minutesLeft} min left. Owner notified.`);
      this.say(`${r.id}: heads-up, ${minutesLeft} min left on the ${SLA_SHORT[r.stage].toLowerCase()} SLA (${formatMinutes(r.stage_sla_minutes)}) for ${r.hostname}.`, "step");
      await this.notify(site, r.id, "sla_warning", { stage: r.stage, minutesLeft });
    }
    const due = this.sql.exec<{ id: number }>(`SELECT id FROM notifications WHERE status = 'retrying' AND next_attempt_at <= ?`, now).toArray();
    for (const { id } of due) await this.deliver(id);
    try {
      await this.sendDueReports(site, now);
    } catch (err) {
      console.error("weekly report emails failed:", String(err));
    }
    this.broadcastState(site);
    await this.scheduleAlarm();
  }

  // ---------- Reports ----------

  /**
   * The weekly business review (no options: the last 7 days) or an ad-hoc report for a date range.
   * Code computes every number; the LLM writes the summary from those numbers and is checked against them.
   */
  async report(site: string, opts: { from?: unknown; to?: unknown } = {}) {
    const built = this.buildSiteReport(site, opts);
    if (!built.ok) return built;
    const { report } = built;
    const summary = await writeReportSummary(this.env.AI, reportFacts(report), templateSummary(report));
    return {
      ok: true as const,
      report,
      summary: summary.text,
      summary_source: summary.source,
      markdown: reportMarkdown(report, summary.text),
    };
  }

  /** The report numbers alone, with no AI call. Used by the CSV export, which is just the figures. */
  async reportData(site: string, opts: { from?: unknown; to?: unknown } = {}) {
    return this.buildSiteReport(site, opts);
  }

  private buildSiteReport(site: string, opts: { from?: unknown; to?: unknown }) {
    this.ensureSeeded(site);
    const now = Date.now();
    let range;
    if (opts.from != null || opts.to != null) {
      const parsed = adhocRange(opts.from, opts.to, now);
      if (!parsed.ok) return { ok: false as const, error: parsed.error };
      range = parsed.range;
    } else {
      range = weeklyRange(now);
    }
    return { ok: true as const, report: buildReport({ site: this.meta("site") ?? site.toUpperCase(), repairs: this.repairs(), assets: this.assets(), now, range }) };
  }

  // ---------- Emailed reports ----------
  // People are added by the public form (they must confirm first, unless delivery is simulated) or by the
  // administrator (trusted). Weekly sends run from the same Durable Object alarm as the SLA warnings.

  private newToken(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  private recipient(where: "email" | "token" | "id", value: string | number): RecipientRow | null {
    return (this.sql.exec(`SELECT * FROM email_recipients WHERE ${where} = ?`, value).toArray()[0] as unknown as RecipientRow | undefined) ?? null;
  }

  private rememberOrigin(origin?: string) {
    if (origin && !(this.env as MailEnv).PUBLIC_API_URL?.trim()) this.setMeta("api_origin", origin);
  }

  /** The Worker's public address, for confirm and unsubscribe links. */
  private apiBase(): string {
    return ((this.env as MailEnv).PUBLIC_API_URL?.trim() || this.meta("api_origin") || "").replace(/\/$/, "");
  }

  private mailLog(kind: string, recipient: string, status: string, detail: string, via: string) {
    this.sql.exec(`INSERT INTO email_log (ts, recipient, kind, status, detail, via) VALUES (?, ?, ?, ?, ?, ?)`, Date.now(), recipient, kind, status, detail.slice(0, 300), via);
  }

  private pruneEmail() {
    this.sql.exec(`DELETE FROM email_recipients WHERE verified = 0 AND created_at < ?`, Date.now() - PENDING_TTL_MS);
    this.sql.exec(`DELETE FROM email_log WHERE id <= (SELECT COALESCE(MAX(id), 0) FROM email_log) - ?`, EMAIL_LOG_KEEP);
  }

  private countLog(sinceMs: number, where: string, ...args: (string | number)[]): number {
    return (this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM email_log WHERE ts > ? AND ${where}`, Date.now() - sinceMs, ...args).toArray()[0]?.n ?? 0);
  }

  private setSchedule(id: number, weekly: boolean, day: number, hour: number, tz: string) {
    this.sql.exec(
      `UPDATE email_recipients SET weekly_enabled = ?, day = ?, hour = ?, tz = ?, next_run_at = ?, attempts = 0 WHERE id = ?`,
      weekly ? 1 : 0, day, hour, tz, weekly ? nextWeeklyRun(Date.now(), day, hour, tz) : null, id,
    );
    void this.scheduleAlarm();
  }

  private async emailReportData(site: string) {
    const r = await this.report(site);
    if (!r.ok) throw new Error(r.error);
    return { report: r.report, summary: r.summary, source: r.summary_source };
  }

  /** Sends the weekly report to one person and records the outcome. Never throws. */
  private async deliverReport(
    site: string,
    rec: RecipientRow,
    data: { report: Parameters<typeof reportEmail>[0]; summary: string; source: "llm" | "template" },
    via: string,
  ): Promise<{ ok: true; mode: "sent" | "simulated"; detail: string } | { ok: false; error: string }> {
    const msg = reportEmail(data.report, data.summary, {
      recipient: rec.email,
      unsubscribeUrl: `${this.apiBase()}/api/sites/${site.toUpperCase()}/email-reports/unsubscribe?token=${rec.token}`,
      appUrl: (this.env as MailEnv).APP_URL?.trim() || null,
      summarySource: data.source,
    });
    try {
      const res = await sendMail(this.env as MailEnv, rec.email, msg);
      this.mailLog("report", rec.email, res.mode, res.detail, via);
      this.sql.exec(`UPDATE email_recipients SET last_sent_at = ?, last_status = ?, last_error = NULL WHERE id = ?`, Date.now(), res.mode, rec.id);
      return { ok: true, mode: res.mode, detail: res.detail };
    } catch (err) {
      const reason = friendlyMailError(err);
      this.mailLog("report", rec.email, "failed", reason, via);
      this.sql.exec(`UPDATE email_recipients SET last_status = 'failed', last_error = ? WHERE id = ?`, reason, rec.id);
      return { ok: false, error: reason };
    }
  }

  /** Called by the alarm: sends the weekly report to everyone who is due, then books each one's next time. */
  private async sendDueReports(site: string, now: number) {
    const due = this.sql
      .exec(`SELECT * FROM email_recipients WHERE verified = 1 AND weekly_enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?`, now)
      .toArray() as unknown as RecipientRow[];
    if (!due.length) return;
    const data = await this.emailReportData(site); // one report (and one summary) for everyone due
    for (const rec of due) {
      // Book the next time first, so a crash can't send the same report twice.
      const nextWeekly = nextWeeklyRun(now, rec.day, rec.hour, rec.tz);
      this.sql.exec(`UPDATE email_recipients SET next_run_at = ? WHERE id = ?`, nextWeekly, rec.id);
      const res = await this.deliverReport(site, rec, data, "schedule");
      const plan = planAfterSend(res.ok, Date.now(), nextWeekly, rec.attempts);
      this.sql.exec(`UPDATE email_recipients SET next_run_at = ?, attempts = ? WHERE id = ?`, plan.next_run_at, plan.attempts, rec.id);
    }
  }

  private describePending(p: PendingIntent): string {
    const weekly = p.weekly ? `the weekly report ${describeSchedule(p.day, p.hour, p.tz).replace(/^(\w+)s at/, "every $1 at")}` : "";
    const once = p.send_now ? "one copy of the current report (last 7 days)" : "";
    return [weekly, once].filter(Boolean).join(", plus ");
  }

  // ----- Public: add yourself -----

  /**
   * The Reports panel's "send to an email address". With delivery simulated, nothing leaves the Worker, so the
   * address is accepted straight away. With live delivery, a new address (or any change to its weekly schedule)
   * waits for the person to confirm from their own inbox, so nobody can be signed up by someone else.
   */
  async emailSubscribe(site: string, body: Record<string, unknown>, origin: string) {
    this.ensureSeeded(site);
    this.rememberOrigin(origin);
    this.pruneEmail();
    const fail = (status: number, error: string) => ({ ok: false as const, status, error });
    if (this.meta("email_public_signups") === "0") return fail(403, "Adding email addresses is turned off by the administrator.");
    const email = normalizeEmail(body.email);
    if (!email) return fail(400, "Enter a valid email address.");
    const weekly = body.weekly === true;
    const sendNow = body.send_now !== false;
    if (!weekly && !sendNow) return fail(400, "Choose to send the report now, every week, or both.");
    let day = 1, hour = 8, tz = "UTC";
    if (weekly) {
      const d = parseDay(body.day ?? 1);
      const h = validHour(body.hour ?? 8);
      const z = validTimeZone(body.tz ?? "UTC");
      if (d == null) return fail(400, "Pick a day of the week.");
      if (h == null) return fail(400, "Pick an hour from 0 to 23.");
      if (!z) return fail(400, "Pick a valid time zone.");
      [day, hour, tz] = [d, h, z];
    }
    if (this.countLog(DAY_MS, "via = 'public'") >= PUBLIC_DAILY_EMAIL_CAP) return fail(429, "Too many report emails have been requested today. Try again tomorrow.");

    const now = Date.now();
    let rec = this.recipient("email", email);
    const live = mailMode(this.env as MailEnv) === "live";
    const count = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM email_recipients`).toArray()[0]?.n ?? 0;
    if (!rec && count >= MAX_RECIPIENTS) return fail(429, "The list is full. Ask the administrator to remove addresses.");

    if (!live) {
      // Simulated delivery: no real mail leaves, so there is nobody to protect and the address is accepted at once.
      if (!rec) {
        this.sql.exec(`INSERT INTO email_recipients (email, token, verified, source, created_at) VALUES (?, ?, 1, 'public', ?)`, email, this.newToken(), now);
        rec = this.recipient("email", email)!;
      }
      if (weekly) this.setSchedule(rec.id, true, day, hour, tz);
      let sent = "";
      if (sendNow) {
        const res = await this.deliverReport(site, rec, await this.emailReportData(site), "public");
        sent = res.ok ? " The email was simulated (nothing was actually sent); see the administrator's email log." : ` Sending failed: ${res.error}`;
      }
      const fresh = this.recipient("email", email)!;
      return {
        ok: true as const, status: weekly ? "scheduled" : "sent", simulated: true,
        next_send_at: weekly ? fresh.next_run_at : null,
        message: `${weekly ? `Added to the weekly report list: ${describeSchedule(day, hour, tz)}. Next send: ${formatLocal(fresh.next_run_at!, tz)}.` : "Report sent."}${sent}`,
      };
    }

    // Live delivery. A confirmed address asking for a one-off copy needs no confirmation (limited to 3 a day).
    if (rec?.verified && !weekly) {
      if (this.countLog(DAY_MS, "kind = 'report' AND recipient = ?", email) >= PER_ADDRESS_DAILY_REPORTS) return fail(429, "This address already received the report 3 times today.");
      const res = await this.deliverReport(site, rec, await this.emailReportData(site), "public");
      return res.ok ? { ok: true as const, status: "sent", simulated: false, message: `Report sent to ${email}.` } : fail(502, res.error);
    }
    if (rec?.confirmation_sent_at && now - rec.confirmation_sent_at < CONFIRM_COOLDOWN_MS) {
      return fail(429, "A confirmation email was already sent to this address in the last hour. Check the inbox (and spam).");
    }
    const pending: PendingIntent = { weekly, day, hour, tz, send_now: sendNow };
    if (!rec) {
      this.sql.exec(`INSERT INTO email_recipients (email, token, verified, source, created_at) VALUES (?, ?, 0, 'public', ?)`, email, this.newToken(), now);
      rec = this.recipient("email", email)!;
    }
    this.sql.exec(`UPDATE email_recipients SET pending = ?, confirmation_sent_at = ? WHERE id = ?`, JSON.stringify(pending), now, rec.id);
    const msg = confirmationEmail({
      site: site.toUpperCase(), recipient: email, what: this.describePending(pending), weekly: pending.weekly,
      confirmUrl: `${this.apiBase()}/api/sites/${site.toUpperCase()}/email-reports/confirm?token=${rec.token}`,
    });
    try {
      const res = await sendMail(this.env as MailEnv, email, msg);
      this.mailLog("confirmation", email, res.mode, res.detail, "public");
    } catch (err) {
      const reason = friendlyMailError(err);
      this.mailLog("confirmation", email, "failed", reason, "public");
      if (!rec.verified) this.sql.exec(`DELETE FROM email_recipients WHERE id = ?`, rec.id); // nothing to confirm, so don't keep it
      return fail(502, `The confirmation email couldn't be sent: ${reason}`);
    }
    return { ok: true as const, status: "confirmation_sent", simulated: false, message: `Check ${email} for a confirmation email. Nothing is sent until you confirm.` };
  }

  /** What a confirm link would do, for the page that asks the person to press Confirm. */
  emailConfirmPreview(token: string) {
    const rec = token ? this.recipient("token", token) : null;
    if (!rec) return { ok: false as const };
    const pending = rec.pending ? (JSON.parse(rec.pending) as PendingIntent) : null;
    return { ok: true as const, email: rec.email, what: pending ? this.describePending(pending) : "", already: !pending && rec.verified === 1 };
  }

  async emailConfirm(site: string, token: string, origin: string) {
    this.ensureSeeded(site);
    this.rememberOrigin(origin);
    const rec = token ? this.recipient("token", token) : null;
    if (!rec) return { ok: false as const, message: "This link isn't valid any more. It may have been used, or the address was removed." };
    const pending = rec.pending ? (JSON.parse(rec.pending) as PendingIntent) : null;
    if (!pending) return { ok: true as const, message: `${rec.email} is already confirmed.` };
    this.sql.exec(`UPDATE email_recipients SET verified = 1, pending = NULL WHERE id = ?`, rec.id);
    if (pending.weekly) this.setSchedule(rec.id, true, pending.day, pending.hour, pending.tz);
    const parts: string[] = [];
    if (pending.weekly) parts.push(`You'll get the weekly report ${describeSchedule(pending.day, pending.hour, pending.tz)}`);
    if (pending.send_now) {
      const res = await this.deliverReport(site, this.recipient("id", rec.id)!, await this.emailReportData(site), "public");
      parts.push(res.ok ? "A copy of the current report is on its way" : `The report couldn't be sent just now (${res.error})`);
    }
    return { ok: true as const, message: `${rec.email} is confirmed. ${parts.join(". ")}.` };
  }

  emailUnsubscribePreview(token: string) {
    const rec = token ? this.recipient("token", token) : null;
    return rec ? { ok: true as const, email: rec.email } : { ok: false as const };
  }

  async emailUnsubscribe(site: string, token: string) {
    const rec = token ? this.recipient("token", token) : null;
    if (!rec) return { ok: false as const, message: "This link isn't valid any more. The address may already be removed." };
    this.sql.exec(`DELETE FROM email_recipients WHERE id = ?`, rec.id);
    this.mailLog("unsubscribe", rec.email, "removed", "Removed with the unsubscribe link in an email", "public");
    void this.scheduleAlarm();
    return { ok: true as const, message: `${rec.email} was removed. You won't get any more reports.` };
  }

  // ----- Administrator -----

  private adminRow(r: RecipientRow) {
    return {
      id: r.id, email: r.email, confirmed: r.verified === 1, source: r.source, created_at: r.created_at,
      weekly_enabled: r.weekly_enabled === 1, day: r.day, hour: r.hour, tz: r.tz,
      next_run_at: r.weekly_enabled === 1 && r.verified === 1 ? r.next_run_at : null,
      next_run_local: r.weekly_enabled === 1 && r.verified === 1 && r.next_run_at ? formatLocal(r.next_run_at, r.tz) : null,
      last_sent_at: r.last_sent_at, last_status: r.last_status, last_error: r.last_error,
      awaiting: r.pending ? this.describePending(JSON.parse(r.pending) as PendingIntent) : null,
    };
  }

  /** Everything the Admin page shows. */
  adminEmailOverview(site: string, origin: string) {
    this.ensureSeeded(site);
    this.rememberOrigin(origin);
    this.pruneEmail();
    const env = this.env as MailEnv;
    const recipients = (this.sql.exec(`SELECT * FROM email_recipients ORDER BY email`).toArray() as unknown as RecipientRow[]).map((r) => this.adminRow(r));
    const log = this.sql.exec(`SELECT id, ts, recipient, kind, status, detail, via FROM email_log ORDER BY id DESC LIMIT 50`).toArray();
    return {
      ok: true as const,
      site: site.toUpperCase(),
      mode: mailMode(env),
      from: env.EMAIL_FROM?.trim() || null,
      public_signups: this.meta("email_public_signups") !== "0",
      limits: { max_recipients: MAX_RECIPIENTS, public_emails_per_day: PUBLIC_DAILY_EMAIL_CAP, reports_per_address_per_day: PER_ADDRESS_DAILY_REPORTS },
      now: Date.now(),
      recipients,
      log,
    };
  }

  /** The administrator adds an address directly. It is trusted, so no confirmation email. */
  async adminEmailAdd(site: string, body: Record<string, unknown>, origin: string) {
    this.ensureSeeded(site);
    this.rememberOrigin(origin);
    const email = normalizeEmail(body.email);
    if (!email) return { ok: false as const, status: 400, error: "Enter a valid email address." };
    if (this.recipient("email", email)) return { ok: false as const, status: 409, error: `${email} is already on the list.` };
    const count = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM email_recipients`).toArray()[0]?.n ?? 0;
    if (count >= MAX_RECIPIENTS) return { ok: false as const, status: 429, error: `The list is limited to ${MAX_RECIPIENTS} addresses.` };
    const sched = this.readSchedule(body);
    if (!sched.ok) return { ok: false as const, status: 400, error: sched.error };
    this.sql.exec(`INSERT INTO email_recipients (email, token, verified, source, created_at) VALUES (?, ?, 1, 'admin', ?)`, email, this.newToken(), Date.now());
    const rec = this.recipient("email", email)!;
    this.setSchedule(rec.id, sched.weekly, sched.day, sched.hour, sched.tz);
    this.mailLog("admin", email, "added", "Added by the administrator", "admin");
    return { ok: true as const, recipient: this.adminRow(this.recipient("id", rec.id)!) };
  }

  private readSchedule(body: Record<string, unknown>, current?: RecipientRow): { ok: true; weekly: boolean; day: number; hour: number; tz: string } | { ok: false; error: string } {
    const weekly = body.weekly_enabled === undefined ? (current ? current.weekly_enabled === 1 : false) : body.weekly_enabled === true;
    const day = parseDay(body.day ?? current?.day ?? 1);
    const hour = validHour(body.hour ?? current?.hour ?? 8);
    const tz = validTimeZone(body.tz ?? current?.tz ?? "UTC");
    if (day == null) return { ok: false, error: "Pick a day of the week." };
    if (hour == null) return { ok: false, error: "Pick an hour from 0 to 23." };
    if (!tz) return { ok: false, error: "Pick a valid time zone." };
    return { ok: true, weekly, day, hour, tz };
  }

  /** Changes one address's weekly settings. */
  adminEmailUpdate(site: string, id: number, body: Record<string, unknown>) {
    this.ensureSeeded(site);
    const rec = this.recipient("id", id);
    if (!rec) return { ok: false as const, status: 404, error: "That address isn't on the list." };
    if (!rec.verified) return { ok: false as const, status: 409, error: "This address hasn't confirmed yet. Remove it, or add it yourself to skip the confirmation." };
    const sched = this.readSchedule(body, rec);
    if (!sched.ok) return { ok: false as const, status: 400, error: sched.error };
    this.setSchedule(rec.id, sched.weekly, sched.day, sched.hour, sched.tz);
    this.mailLog("admin", rec.email, "updated", sched.weekly ? `Weekly: ${describeSchedule(sched.day, sched.hour, sched.tz)}` : "Weekly sending turned off", "admin");
    return { ok: true as const, recipient: this.adminRow(this.recipient("id", rec.id)!) };
  }

  async adminEmailSend(site: string, id: number, origin: string) {
    this.ensureSeeded(site);
    this.rememberOrigin(origin);
    const rec = this.recipient("id", id);
    if (!rec) return { ok: false as const, status: 404, error: "That address isn't on the list." };
    if (!rec.verified) return { ok: false as const, status: 409, error: "This address hasn't confirmed yet." };
    const res = await this.deliverReport(site, rec, await this.emailReportData(site), "admin");
    return res.ok
      ? { ok: true as const, message: res.mode === "simulated" ? `Simulated: ${rec.email} would have received the report (delivery isn't configured).` : `Report sent to ${rec.email}.`, recipient: this.adminRow(this.recipient("id", id)!) }
      : { ok: false as const, status: 502, error: res.error };
  }

  adminEmailRemove(site: string, id: number) {
    this.ensureSeeded(site);
    const rec = this.recipient("id", id);
    if (!rec) return { ok: false as const, status: 404, error: "That address isn't on the list." };
    this.sql.exec(`DELETE FROM email_recipients WHERE id = ?`, id);
    this.mailLog("admin", rec.email, "removed", "Removed by the administrator", "admin");
    void this.scheduleAlarm();
    return { ok: true as const };
  }

  adminEmailSettings(site: string, body: Record<string, unknown>) {
    this.ensureSeeded(site);
    if (typeof body.public_signups !== "boolean") return { ok: false as const, status: 400, error: "public_signups must be true or false." };
    this.setMeta("email_public_signups", body.public_signups ? "1" : "0");
    return { ok: true as const, public_signups: body.public_signups };
  }

  // ---------- SLA settings ----------

  /** Updates SLA targets. New targets apply to stages that start after the change. */
  setSlaTargets(site: string, targets: Record<string, unknown>): { ok: true; sla_targets: SlaTargets } | { ok: false; error: string } {
    this.ensureSeeded(site);
    const current = this.slaTargets();
    const changes: string[] = [];
    for (const [stage, value] of Object.entries(targets)) {
      if (!isSlaStage(stage)) return { ok: false, error: `Unknown SLA stage: ${stage}` };
      const minutes = validSlaMinutes(value);
      if (minutes == null) return { ok: false, error: `${SLA_SHORT[stage]} SLA must be a whole number of minutes from 1 to 10080 (7 days).` };
      if (minutes !== current[stage]) changes.push(`${SLA_SHORT[stage]} ${formatMinutes(current[stage])} to ${formatMinutes(minutes)}`);
      this.sql.exec(`INSERT INTO sla (stage, minutes) VALUES (?, ?) ON CONFLICT(stage) DO UPDATE SET minutes = excluded.minutes`, stage, minutes);
    }
    if (changes.length) this.say(`SLA targets updated: ${changes.join("; ")}. New targets apply to stages that start from now on.`, "step");
    this.broadcastState(site);
    return { ok: true, sla_targets: this.slaTargets() };
  }

  // ---------- Rate limit ----------

  /**
   * Counts one call against a bucket of this site. Returns how long to wait when the bucket is full; a refused
   * call is not counted, so waiting out the window is enough.
   */
  private takeRate(bucket: string, rules: Rule[]): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = Date.now();
    this.sql.exec(`DELETE FROM rate_events WHERE bucket = ? AND ts <= ?`, bucket, now - longestWindow(rules));
    const calls = this.sql.exec<{ ts: number }>(`SELECT ts FROM rate_events WHERE bucket = ?`, bucket).toArray().map((r) => r.ts);
    const verdict = checkLimit(calls, now, rules);
    if (verdict.ok) this.sql.exec(`INSERT INTO rate_events (bucket, ts) VALUES (?, ?)`, bucket, now);
    return verdict;
  }

  private chatLimitMessage(site: string, retryAfterMs: number) {
    return `${site.toUpperCase()} is getting a lot of messages right now, so I'm pausing to keep the demo available for everyone. Please try again in ${waitText(retryAfterMs)}.`;
  }

  /**
   * One chat message from a person, checked against the site's rate limit first. A message over the limit is not
   * stored, not sent to the AI, and not added to the conversation: the sender is told how long to wait.
   */
  async chatRequest(site: string, text: string): Promise<{ limited: false; reply: string } | { limited: true; reply: string; retry_after_s: number }> {
    this.ensureSeeded(site);
    const env = this.env as Env & { CHAT_PER_MINUTE?: string; CHAT_PER_HOUR?: string };
    const verdict = this.takeRate("chat", chatRules(env.CHAT_PER_MINUTE, env.CHAT_PER_HOUR));
    if (!verdict.ok) return { limited: true, reply: this.chatLimitMessage(site, verdict.retryAfterMs), retry_after_s: Math.ceil(verdict.retryAfterMs / 1000) };
    return { limited: false, reply: await this.chat(site, text) };
  }

  /** The report with its AI summary, for a person pressing the button. The weekly emails use `report` directly and are not counted. */
  async publicReport(site: string, opts: { from?: unknown; to?: unknown } = {}) {
    this.ensureSeeded(site);
    const verdict = this.takeRate("report", REPORT_RULES);
    if (!verdict.ok) {
      return {
        ok: false as const,
        limited: true as const,
        retry_after_s: Math.ceil(verdict.retryAfterMs / 1000),
        error: `Reports for ${site.toUpperCase()} are being requested very often. Please try again in ${waitText(verdict.retryAfterMs)}. The CSV export has no limit.`,
      };
    }
    return this.report(site, opts);
  }

  // ---------- The agent ----------

  /** Handles one chat message from an engineer. Also exposed over HTTP for testing with curl. */
  async chat(site: string, text: string): Promise<string> {
    this.ensureSeeded(site);
    const history = this.history();
    this.say(text, "chat", "user");
    const openSummary = this.openRepairs()
      .map((r) => `${r.id} ${r.hostname} ${r.part} ${r.stage}`)
      .join("; ");
    let reply: string;
    try {
      reply = await this.handleChat(site, text, history, openSummary);
    } catch (err) {
      // Never leave the engineer waiting: say what failed, in plain words.
      console.error("chat failed:", String(err));
      reply = `Sorry, I couldn't finish that (${String(err).replace(/^Error:\s*/, "").slice(0, 160)}). Nothing else was changed; please try again.`;
    }
    this.say(reply);
    this.broadcastState(site);
    return reply;
  }

  private async handleChat(site: string, text: string, history: ChatTurn[], openSummary: string): Promise<string> {
    const intent = await extractIntent(this.env.AI, site.toUpperCase(), history, text, openSummary);

    let reply: string;
    const pending = this.pendingReport();
    const namesNewAsset = Boolean(intent.hostname || intent.serial || (intent.rack != null && intent.u != null));
    if (
      pending &&
      !namesNewAsset &&
      intent.intent !== "step_update" &&
      intent.intent !== "status_question" &&
      (intent.suspected_part || guessPart(text))
    ) {
      // The engineer is answering "which part?" for a failure reported in the previous message.
      reply = await this.openRepair(site, pending.serial, pending.symptom, (intent.suspected_part ?? guessPart(text))!);
    } else if (intent.intent === "report_failure") {
      reply = await this.reportFailure(site, intent, text);
    } else if (intent.intent === "step_update" && intent.step_event) {
      reply = await this.sendStepEvent(site, intent.step_event, intent.repair_id);
    } else if (intent.intent === "progress_note") {
      reply = this.addProgressNote(intent, text);
    } else if (intent.intent === "status_question") {
      reply = await answerFromFacts(this.env.AI, text, this.facts(site));
    } else {
      reply = intent.reply ?? HELP;
    }
    return reply;
  }

  /** A "which part?" question still waiting for an answer. Expires after 15 minutes. */
  private pendingReport(): { serial: string; symptom: string } | null {
    const raw = this.meta("pending_report");
    if (!raw) return null;
    const p = JSON.parse(raw) as { serial: string; symptom: string; at?: number };
    if (!p.at || Date.now() - p.at > 15 * 60_000) {
      this.setMeta("pending_report", null);
      return null;
    }
    return p;
  }

  private async reportFailure(site: string, intent: Intent, text: string): Promise<string> {
    // The model's fields first; then anything in the text it didn't extract, such as a DCIM Name or an IP address.
    const fromText = parseAssetRef(text);
    const asset = findAsset(this.assets(), intent) ?? findAsset(this.assets(), fromText);
    if (!asset) {
      const named =
        intent.hostname ?? intent.serial ?? fromText.name ?? fromText.ip ?? (intent.rack != null && intent.u != null ? `rack ${intent.rack} U${intent.u}` : null);
      if (named) return `I can't find ${named} in the DCIM records for ${site.toUpperCase()}. Check the hostname, serial, or rack and U.`;
      return intent.reply ?? `Which server? Give me the hostname (for example ${site.toLowerCase()}-r12-u18) or the rack and U position.`;
    }
    if (asset.kind === "passive") {
      return `${asset.name} is a passive device (${asset.vendor} ${asset.model}) in ${site.toUpperCase()}-R${asset.rack} U${asset.u}, with no parts to replace. Report the switch or server on the other end of the link instead.`;
    }
    const existing = this.openRepairs().find((r) => r.serial === asset.serial);
    if (existing) return `${existing.id} is already open on ${asset.hostname} (stage: ${existing.stage.replace(/_/g, " ")}).`;
    const symptom = intent.symptom ?? "No symptom given";
    const part = intent.suspected_part ?? guessPart(symptom);
    if (!part) {
      this.setMeta("pending_report", JSON.stringify({ serial: asset.serial, symptom, at: Date.now() }));
      return `Found ${asset.hostname} (${asset.vendor} ${asset.model}, ${asset.serial}). Which part do you suspect: PSU, DIMM, NVMe, fan, NIC, optic, GPU, or motherboard?`;
    }
    return this.openRepair(site, asset.serial, symptom, part);
  }

  private async openRepair(site: string, serial: string, symptom: string, part: PartType): Promise<string> {
    this.setMeta("pending_report", null);
    const asset = this.assets().find((a) => a.serial === serial)!;
    const seq = Number(this.meta("repair_seq") ?? "0") + 1;
    this.setMeta("repair_seq", String(seq));
    const id = `R-${String(seq).padStart(4, "0")}`;
    const workflowId = `${site}-${id}-${Date.now().toString(36)}`.toLowerCase();
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO repairs (id, workflow_id, serial, hostname, symptom, part, stage, path, rma_number, rma_opened_at, sla_breached, attempts, opened_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, 'verifying', NULL, NULL, NULL, 0, 1, ?, NULL)`,
      id, workflowId, serial, asset.hostname, symptom, part, now,
    );
    this.logEvent(id, `Repair opened from chat: ${symptom}`);
    try {
      await this.env.REPAIR_WORKFLOW.create({ id: workflowId, params: { site: site.toUpperCase(), repairId: id } satisfies RepairParams });
    } catch (err) {
      // Without a workflow the repair can't move, so cancel it rather than leave it open forever.
      this.sql.exec(`UPDATE repairs SET stage = 'cancelled', closed_at = ? WHERE id = ?`, Date.now(), id);
      this.logEvent(id, `Cancelled: the repair workflow could not start (${String(err).slice(0, 120)})`);
      throw new Error(`the repair workflow could not start, so ${id} was cancelled`);
    }
    await this.notify(site, id, "repair_opened");
    const warranty = !asset.warranty_end
      ? "of unknown warranty status (no Warranty End in DCIM)"
      : inWarranty(asset, now)
        ? `in warranty until ${asset.warranty_end}`
        : `OUT of warranty since ${asset.warranty_end}`;
    return `Opened ${id} for ${asset.hostname} (${asset.name}, ${asset.vendor} ${asset.model}, ${asset.serial}). Suspected part: ${part.toUpperCase()}. Asset is ${warranty}. The repair workflow is verifying the DCIM record and checking spares now.`;
  }

  private async sendStepEvent(site: string, event: StepEvent, repairId?: string | null): Promise<string> {
    this.ensureSeeded(site);
    const open = this.openRepairs();
    const repair = pickRepairForEvent(open, event, repairId);
    const label = event.replace(/_/g, " ");
    if (!repair) {
      if (open.length === 0) return "There are no open repairs right now.";
      const list = open.map((r) => `${r.id} (${r.hostname}, ${r.stage.replace(/_/g, " ")})`).join(", ");
      return repairId
        ? `${repairId} isn't waiting for "${label}". Open repairs: ${list}.`
        : `Which repair is that for? Open repairs: ${list}.`;
    }
    let instance: WorkflowInstance;
    try {
      instance = await this.env.REPAIR_WORKFLOW.get(repair.workflow_id);
    } catch {
      return `${repair.id}'s workflow is no longer running, so the update wasn't recorded. Reset the demo or open a new repair for ${repair.hostname}.`;
    }
    if (event === "validation_passed" || event === "validation_failed") {
      await instance.sendEvent({ type: "validation_result", payload: { passed: event === "validation_passed" } });
    } else {
      await instance.sendEvent({ type: event, payload: { at: Date.now() } });
    }
    this.logEvent(repair.id, `Engineer reported: ${label}`);
    return `Got it. Recorded "${label}" on ${repair.id} (${repair.hostname}).`;
  }

  /**
   * Information about an open repair that does not move it forward: the vendor was contacted, an ETA, a delay,
   * a tracking number. It goes in the repair's audit trail and in what the agent knows when asked about it.
   * The stage never changes here; only a step the engineer says has happened does that.
   */
  private addProgressNote(intent: Intent, text: string): string {
    const open = this.openRepairs();
    if (open.length === 0) return "There are no open repairs right now, so I have nothing to add that to.";
    const repair = pickRepairForNote(open, { repairId: intent.repair_id, hostname: intent.hostname });
    if (!repair) {
      const list = open.map((r) => `${r.id} (${r.hostname}, ${r.stage.replace(/_/g, " ")})`).join(", ");
      return intent.repair_id
        ? `I don't see ${intent.repair_id} among the open repairs: ${list}.`
        : `Which repair is that note for? Open repairs: ${list}.`;
    }
    this.logEvent(repair.id, `Engineer note: ${text.replace(/\s+/g, " ").trim().slice(0, 300)}`);
    const next: Record<string, string> = {
      awaiting_part: 'tell me when the part arrives ("the part arrived")',
      awaiting_replacement: 'tell me when it is swapped ("part replaced")',
      awaiting_validation: 'tell me the result ("validation passed" or "validation failed")',
    };
    const stage = repair.stage.replace(/_/g, " ");
    const hint = intent.proposed_step
      ? ` I didn't move it forward, because that doesn't say the step happened. When it has, ${next[repair.stage] ?? "tell me"}.`
      : next[repair.stage]
        ? ` It is still ${stage}; ${next[repair.stage]}.`
        : "";
    return `Noted on ${repair.id} (${repair.hostname}) and added to its timeline.${hint}`;
  }

  // ---------- Steps called by the RepairWorkflow (RPC) ----------

  async wfVerify(site: string, repairId: string) {
    this.ensureSeeded(site);
    const r = this.repair(repairId);
    const asset = this.assets().find((a) => a.serial === r.serial);
    if (!asset) {
      this.logEvent(repairId, `Serial ${r.serial} not found in DCIM`);
      return { found: false };
    }
    this.setAssetStatus(asset.serial, "in_repair");
    this.logEvent(repairId, `DCIM record verified: ${asset.hostname}, rack ${asset.rack} U${asset.u}, ${asset.serial}. Marked in repair.`);
    this.broadcastState(site);
    return { found: true, vendor: asset.vendor };
  }

  async wfUseSpare(site: string, repairId: string): Promise<boolean> {
    const r = this.repair(repairId);
    const qty = this.spares()[r.part] ?? 0;
    if (qty <= 0) {
      this.logEvent(repairId, `No ${r.part.toUpperCase()} spares on site`);
      return false;
    }
    this.sql.exec(`UPDATE spares SET qty = qty - 1 WHERE part = ?`, r.part);
    this.sql.exec(`UPDATE repairs SET path = 'spare' WHERE id = ?`, repairId);
    this.setStage(repairId, "awaiting_replacement");
    this.logEvent(repairId, `Reserved 1 ${r.part.toUpperCase()} spare (${qty - 1} left). Failed part goes back to the vendor to replenish stock.`);
    this.say(`${repairId}: a ${r.part.toUpperCase()} spare is on site and reserved for ${r.hostname}. Swap the part, then tell me when it's replaced.`, "step");
    this.broadcastState(site);
    return true;
  }

  async wfOpenRma(site: string, repairId: string) {
    const r = this.repair(repairId);
    const asset = this.assets().find((a) => a.serial === r.serial);
    const prefix = VENDOR_RMA_PREFIX[asset?.vendor ?? ""] ?? "RMA";
    const rma = `${prefix}-${Math.floor(40000 + Math.random() * 59999)}`;
    const now = Date.now();
    this.sql.exec(`UPDATE repairs SET path = 'rma', rma_number = ?, rma_opened_at = ? WHERE id = ?`, rma, now, repairId);
    this.setStage(repairId, "awaiting_part");
    const sla = formatMinutes(this.slaTargets().awaiting_part);
    this.logEvent(repairId, `Opened vendor RMA ${rma} with ${asset?.vendor ?? "vendor"}. Part delivery SLA: ${sla}.`);
    this.say(`${repairId}: no ${r.part.toUpperCase()} spare on site, so I opened RMA ${rma} with ${asset?.vendor ?? "the vendor"}. Part delivery SLA is ${sla}. Tell me when it arrives.`, "step");
    await this.notify(site, repairId, "rma_opened");
    this.broadcastState(site);
    return rma;
  }

  /** The SLA target the workflow should wait with: the one captured when the current stage began. */
  async wfSlaMinutes(site: string, repairId: string): Promise<number> {
    this.ensureSeeded(site);
    const r = this.repair(repairId);
    if (r.stage_sla_minutes != null) return r.stage_sla_minutes;
    return isSlaStage(r.stage) ? this.slaTargets()[r.stage] : 60;
  }

  async wfSlaBreach(site: string, repairId: string, stage: SlaStage) {
    const r = this.repair(repairId);
    const stages = new Set(breachedStages(r));
    stages.add(stage);
    this.sql.exec(`UPDATE repairs SET sla_breached = 1, breached_stages = ? WHERE id = ?`, [...stages].join(","), repairId);
    const target = formatMinutes(r.stage_sla_minutes);
    const escalation: Record<SlaStage, [string, string]> = {
      awaiting_part: [
        `Part delivery SLA (${target}) breached on RMA ${r.rma_number}. Escalated to vendor account team.`,
        `${repairId}: the vendor missed the ${target} part delivery SLA on RMA ${r.rma_number}. I escalated it to the vendor account team and flagged it for the weekly vendor review.`,
      ],
      awaiting_replacement: [
        `Replacement SLA (${target}) breached. Escalated to the site lead to assign an engineer.`,
        `${repairId}: the part has been on site longer than the ${target} replacement SLA. I escalated to the site lead to get an engineer on it.`,
      ],
      awaiting_validation: [
        `Validation SLA (${target}) breached. Escalated to the site lead to finish burn-in and checks.`,
        `${repairId}: validation is past its ${target} SLA. I escalated to the site lead to finish burn-in and health checks.`,
      ],
    };
    this.logEvent(repairId, escalation[stage][0]);
    this.say(escalation[stage][1], "step");
    await this.notify(site, repairId, "sla_breach", { stage });
    this.broadcastState(site);
  }

  async wfPartReceived(site: string, repairId: string) {
    this.sql.exec(`UPDATE repairs SET part_received_at = ? WHERE id = ?`, Date.now(), repairId);
    this.setStage(repairId, "awaiting_replacement");
    this.logEvent(repairId, "RMA part received on site");
    this.say(`${repairId}: RMA part is on site. Swap it, then tell me when it's replaced.`, "step");
    await this.notify(site, repairId, "part_received");
    this.broadcastState(site);
  }

  async wfReplaced(site: string, repairId: string) {
    this.setStage(repairId, "awaiting_validation");
    this.logEvent(repairId, "Part replaced. Waiting on burn-in and health checks.");
    this.say(`${repairId}: part replaced. Run burn-in and health checks, then tell me if validation passed or failed.`, "step");
    this.broadcastState(site);
  }

  async wfValidationFailed(site: string, repairId: string) {
    this.sql.exec(`UPDATE repairs SET attempts = attempts + 1 WHERE id = ?`, repairId);
    this.setStage(repairId, "awaiting_replacement");
    this.logEvent(repairId, "Validation failed. Reseat or replace the part again.");
    this.say(`${repairId}: validation failed. Reseat or replace the part, then tell me when it's done. One more failure escalates to vendor engineering.`, "step");
    await this.notify(site, repairId, "validation_failed");
    this.broadcastState(site);
  }

  async wfClose(site: string, repairId: string, outcome: "resolved" | "escalated", reason?: string) {
    const exists = this.sql.exec(`SELECT 1 FROM repairs WHERE id = ?`, repairId).toArray().length > 0;
    if (!exists) return; // e.g. the demo was reset while this workflow was running
    const r = this.repair(repairId);
    if (!OPEN_STAGES.includes(r.stage)) return; // already closed
    if (reason) this.logEvent(repairId, reason);
    const now = Date.now();
    this.sql.exec(`UPDATE repairs SET stage = ?, closed_at = ? WHERE id = ?`, outcome, now, repairId);
    if (outcome === "resolved") {
      this.setAssetStatus(r.serial, "in_service");
      const minutes = Math.round((now - r.opened_at) / 60000);
      this.logEvent(repairId, `Resolved in ${formatMinutes(minutes)}. ${r.hostname} back in service.`);
      this.say(`${repairId}: validation passed. ${r.hostname} is back in service. Time to repair: ${formatMinutes(minutes)}.`, "step");
    } else {
      this.setAssetStatus(r.serial, "down");
      this.logEvent(repairId, "Escalated to vendor engineering after repeated validation failures. Asset stays down.");
      this.say(`${repairId}: escalated to vendor engineering. ${r.hostname} stays out of service.`, "step");
    }
    await this.notify(site, repairId, outcome === "resolved" ? "repair_resolved" : "repair_escalated");
    void this.scheduleAlarm();
    this.broadcastState(site);
  }

  // ---------- Demo reset ----------

  async reset(site: string) {
    for (const r of this.openRepairs()) {
      try {
        const instance = await this.env.REPAIR_WORKFLOW.get(r.workflow_id);
        await instance.terminate();
      } catch {
        /* already finished */
      }
    }
    // SLA targets are kept, so a reset doesn't undo your settings.
    for (const t of ["meta", "assets", "spares", "repairs", "events", "messages", "notifications"]) this.sql.exec(`DROP TABLE IF EXISTS ${t}`);
    await this.ctx.storage.deleteAlarm();
    this.migrate();
    this.ensureSeeded(site);
    this.broadcastState(site);
    return { ok: true };
  }
}
