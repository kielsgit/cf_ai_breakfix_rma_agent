// Notification routing. Pure logic, unit tested: which events notify whom, on which channel, how urgently.
// The principle: notify the one owner who can act, on a channel that matches the urgency, and page
// only when it's urgent. Everything informational stays in the site's chat channel.
import { SLA_SHORT, type DeviceKind, type SlaStage } from "./logic";

export type NotifyEvent =
  | "repair_opened"
  | "rma_opened"
  | "part_received"
  | "sla_warning"
  | "sla_breach"
  | "validation_failed"
  | "repair_resolved"
  | "repair_escalated";

export type Channel = "chat" | "email" | "page";
export type Urgency = "info" | "act_soon" | "escalation" | "urgent";

export interface NotifyContext {
  site: string;
  repairId: string;
  hostname: string;
  part: string;
  vendor: string;
  critical: boolean; // GPU servers and network switches: an outage pages on-call
  kindLabel?: string; // e.g. "GPU server", "Network switch"
  stage?: SlaStage;
  rma?: string | null;
  minutesLeft?: number;
  slaText?: string; // e.g. "4 h"
  paged?: boolean; // a page is open for this repair, so closing it should resolve the page
}

export interface Delivery {
  channel: Channel;
  audience: string;
  urgency: Urgency;
  message: string;
  action?: "trigger" | "resolve"; // pages only
}

/** Send the warning when this share of a stage's SLA has passed. */
export const WARN_AT = 0.75;

export function warningTime(stageStartedAt: number, slaMinutes: number): number {
  return stageStartedAt + Math.round(slaMinutes * 60_000 * WARN_AT);
}

/**
 * Devices whose outage is urgent on its own: GPU servers (the most expensive capacity) and network
 * switches (one switch down takes many servers with it). CPU, storage, and management devices escalate
 * through the site lead instead.
 */
export function isCriticalAsset(kind: DeviceKind): boolean {
  return kind === "gpu" || kind === "network";
}

export function audiences(site: string, vendor: string) {
  const channel = `#${site.toLowerCase()}-ops`;
  return {
    siteTeam: `Site team (${channel})`,
    engineer: `On-site engineer (${channel} mention)`,
    siteLead: `Site lead (${channel} mention)`,
    vendorContact: `${vendor} RMA contact`,
    vendorAccount: `${vendor} account team`,
    onCall: "On-call manager (PagerDuty)",
  };
}

/** Routes one event to its deliveries. */
export function route(event: NotifyEvent, c: NotifyContext): Delivery[] {
  const a = audiences(c.site, c.vendor);
  const who = `${c.repairId} ${c.hostname}`;
  const part = c.part.toUpperCase();
  const stage = c.stage ? SLA_SHORT[c.stage].toLowerCase() : "";
  switch (event) {
    case "repair_opened": {
      const out: Delivery[] = [{ channel: "chat", audience: a.siteTeam, urgency: "info", message: `${who}: repair opened, suspected ${part}.` }];
      if (c.critical) {
        out.push({ channel: "page", audience: a.onCall, urgency: "urgent", action: "trigger", message: `${who}: ${c.kindLabel ?? "Critical device"} out of service (${part}). Repair in progress.` });
      }
      return out;
    }
    case "rma_opened":
      return [
        { channel: "email", audience: a.vendorContact, urgency: "info", message: `RMA ${c.rma} for ${c.hostname}: ${part} replacement requested. Delivery SLA ${c.slaText}.` },
        { channel: "chat", audience: a.siteTeam, urgency: "info", message: `${who}: no ${part} spare, RMA ${c.rma} opened with ${c.vendor}.` },
      ];
    case "part_received":
      return [{ channel: "chat", audience: a.engineer, urgency: "info", message: `${who}: RMA part is on site and ready to install.` }];
    case "sla_warning":
      if (c.stage === "awaiting_part") {
        return [
          { channel: "email", audience: a.vendorContact, urgency: "act_soon", message: `RMA ${c.rma} for ${c.hostname}: ${c.minutesLeft} min left on the ${c.slaText} delivery SLA. Please confirm the ship date.` },
          { channel: "chat", audience: a.siteTeam, urgency: "act_soon", message: `${who}: ${c.minutesLeft} min left on the part delivery SLA. Vendor reminded.` },
        ];
      }
      return [{ channel: "chat", audience: a.engineer, urgency: "act_soon", message: `${who}: ${c.minutesLeft} min left on the ${stage} SLA (${c.slaText}).` }];
    case "sla_breach": {
      if (c.stage === "awaiting_part") {
        return [
          { channel: "email", audience: a.vendorAccount, urgency: "escalation", message: `Escalation: RMA ${c.rma} for ${c.hostname} missed its ${c.slaText} delivery SLA.` },
          { channel: "chat", audience: a.siteTeam, urgency: "escalation", message: `${who}: part delivery SLA missed. Escalated to the ${c.vendor} account team.` },
        ];
      }
      const out: Delivery[] = [{ channel: "chat", audience: a.siteLead, urgency: "escalation", message: `${who}: ${stage} SLA (${c.slaText}) missed. Needs an engineer now.` }];
      if (c.critical) {
        out.push({ channel: "page", audience: a.onCall, urgency: "urgent", action: "trigger", message: `${who}: ${(c.kindLabel ?? "critical device").toLowerCase()} ${stage} SLA missed.` });
      }
      return out;
    }
    case "validation_failed":
      return [{ channel: "chat", audience: a.engineer, urgency: "act_soon", message: `${who}: validation failed. Reseat or replace again; one more failure escalates.` }];
    case "repair_resolved": {
      const out: Delivery[] = [{ channel: "chat", audience: a.siteTeam, urgency: "info", message: `${who}: validated and back in service.` }];
      if (c.paged) out.push({ channel: "page", audience: a.onCall, urgency: "info", action: "resolve", message: `${who}: resolved, page closed automatically.` });
      return out;
    }
    case "repair_escalated":
      return [
        { channel: "page", audience: a.onCall, urgency: "urgent", action: "trigger", message: `${who}: failed validation twice, escalated to ${c.vendor} engineering. Asset stays down.` },
        { channel: "email", audience: a.vendorAccount, urgency: "escalation", message: `Escalation to engineering: ${c.hostname} (${part}) failed validation twice after RMA ${c.rma ?? "n/a"}.` },
        { channel: "chat", audience: a.siteTeam, urgency: "escalation", message: `${who}: escalated to vendor engineering.` },
      ];
  }
}

/** The routing table in words, shown in the UI and the README. */
export const ROUTING_RULES: { event: string; audience: string; channel: string; urgency: Urgency }[] = [
  { event: "Repair opened, part received, validated", audience: "Site team", channel: "Chat", urgency: "info" },
  { event: "75% of a stage's SLA used", audience: "Stage owner (engineer, or vendor for parts)", channel: "Chat; email to vendor", urgency: "act_soon" },
  { event: "Part delivery SLA missed", audience: "Vendor account team", channel: "Email + chat", urgency: "escalation" },
  { event: "Replacement or validation SLA missed", audience: "Site lead", channel: "Chat mention", urgency: "escalation" },
  { event: "GPU server or network switch down, or its SLA missed; any second validation failure", audience: "On-call manager", channel: "Page (auto-resolves when fixed)", urgency: "urgent" },
];
