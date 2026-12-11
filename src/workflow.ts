// RepairWorkflow: one durable Workflow instance per repair.
// Each step is checkpointed, so a repair that waits days for a vendor part survives restarts and
// deploys. The engineer's chat updates arrive as Workflow events (waitForEvent), and every waiting
// stage is held to its own SLA target: when the target passes, the workflow escalates and keeps waiting.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { SlaStage } from "./logic";
import type { RepairParams, SiteAgent } from "./site";

const MAX_ATTEMPTS = 2;

export class RepairWorkflow extends WorkflowEntrypoint<Env, RepairParams> {
  async run(event: Readonly<WorkflowEvent<RepairParams>>, step: WorkflowStep) {
    const { site, repairId } = event.payload;
    const siteAgent = () => this.env.SITE.get(this.env.SITE.idFromName(site)) as unknown as DurableObjectStub<SiteAgent>;
    try {
      return await this.repair(site, repairId, step, siteAgent);
    } catch (err) {
      // No update for 7 days after an escalation, or a step that kept failing: close the repair as
      // escalated with the reason, instead of leaving it open in the UI with nothing driving it.
      const reason = /timeout|timed out/i.test(String(err))
        ? "No update for 7 days after escalation. Closed as escalated; reopen it when work resumes."
        : `Workflow stopped: ${String(err).slice(0, 160)}. Closed as escalated.`;
      await step.do("close repair: workflow stopped", async () => siteAgent().wfClose(site, repairId, "escalated", reason));
      return { repairId, outcome: "escalated", reason };
    }
  }

  private async repair(site: string, repairId: string, step: WorkflowStep, siteAgent: () => DurableObjectStub<SiteAgent>) {

    /**
     * Waits for an engineer's event within the SLA set for this stage (captured when the stage began).
     * On timeout, records the breach and escalates, then keeps waiting.
     */
    const waitWithinSla = async <T extends Rpc.Serializable<T>>(stage: SlaStage, type: string, label: string) => {
      const minutes = await step.do(`read SLA: ${label}`, async () => siteAgent().wfSlaMinutes(site, repairId));
      try {
        return await step.waitForEvent<T>(`wait within SLA: ${label}`, { type, timeout: `${minutes} minutes` });
      } catch {
        await step.do(`SLA breach: ${label}`, async () => siteAgent().wfSlaBreach(site, repairId, stage));
        return await step.waitForEvent<T>(`wait after escalation: ${label}`, { type, timeout: "7 days" });
      }
    };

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
      await waitWithinSla("awaiting_part", "part_received", "RMA part delivery");
      await step.do("RMA part received", async () => siteAgent().wfPartReceived(site, repairId));
    }

    // 3. Replace and validate, each within its SLA. One retry, then escalate to vendor engineering.
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await waitWithinSla("awaiting_replacement", "part_replaced", `part replacement (attempt ${attempt})`);
      await step.do(`part replaced (attempt ${attempt})`, async () => siteAgent().wfReplaced(site, repairId));
      const result = await waitWithinSla<{ passed: boolean }>("awaiting_validation", "validation_result", `validation (attempt ${attempt})`);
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
