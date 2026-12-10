// RepairWorkflow: one durable Workflow instance per repair.
// Each step is checkpointed, so a repair that waits days for a vendor part survives restarts and
// deploys. The engineer's chat updates arrive as Workflow events (waitForEvent).
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { RepairParams, SiteAgent } from "./site";

const MAX_ATTEMPTS = 2;

export class RepairWorkflow extends WorkflowEntrypoint<Env, RepairParams> {
  async run(event: Readonly<WorkflowEvent<RepairParams>>, step: WorkflowStep) {
    const { site, repairId } = event.payload;
    const siteAgent = () => this.env.SITE.get(this.env.SITE.idFromName(site)) as unknown as DurableObjectStub<SiteAgent>;

    // 1. Verify the asset against the DCIM record and mark it in repair.
    const asset = await step.do("verify asset in DCIM", async () => siteAgent().wfVerify(site, repairId));
    if (!asset.found) {
      await step.do("close: asset not in DCIM", async () => siteAgent().wfClose(site, repairId, "escalated"));
      return { repairId, outcome: "escalated", reason: "asset not in DCIM" };
    }

    // 2. Use an on-site spare if there is one; otherwise open a vendor RMA and hold the vendor to its SLA.
    const usedSpare = await step.do("check and reserve on-site spare", async () => siteAgent().wfUseSpare(site, repairId));
    if (!usedSpare) {
      await step.do("open vendor RMA", async () => siteAgent().wfOpenRma(site, repairId));
      const slaMinutes = Number(this.env.RMA_SLA_MINUTES) || 5;
      try {
        await step.waitForEvent("wait for RMA part within vendor SLA", { type: "part_received", timeout: `${slaMinutes} minutes` });
      } catch {
        // The vendor missed its SLA: escalate, then keep waiting for the part.
        await step.do("escalate vendor SLA breach", async () => siteAgent().wfSlaBreach(site, repairId));
        await step.waitForEvent("wait for RMA part after escalation", { type: "part_received", timeout: "7 days" });
      }
      await step.do("RMA part received", async () => siteAgent().wfPartReceived(site, repairId));
    }

    // 3. Replace and validate. One retry, then escalate to vendor engineering.
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await step.waitForEvent(`wait for part replacement (attempt ${attempt})`, { type: "part_replaced", timeout: "7 days" });
      await step.do(`part replaced (attempt ${attempt})`, async () => siteAgent().wfReplaced(site, repairId));
      const result = await step.waitForEvent<{ passed: boolean }>(`wait for validation (attempt ${attempt})`, {
        type: "validation_result",
        timeout: "7 days",
      });
      if (result.payload?.passed) {
        await step.do("close repair: resolved", async () => siteAgent().wfClose(site, repairId, "resolved"));
        return { repairId, outcome: "resolved", attempts: attempt };
      }
      if (attempt < MAX_ATTEMPTS) {
        await step.do(`validation failed (attempt ${attempt})`, async () => siteAgent().wfValidationFailed(site, repairId));
      }
    }
    await step.do("close repair: escalate to vendor engineering", async () => siteAgent().wfClose(site, repairId, "escalated"));
    return { repairId, outcome: "escalated", attempts: MAX_ATTEMPTS };
  }
}
