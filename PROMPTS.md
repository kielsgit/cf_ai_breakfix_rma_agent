# Prompt history

This project was built with AI assistance: Claude (Anthropic), working in a coding environment that could write files, install packages, and run tests. This file records the prompts I gave the AI, in order, with a short note on what each produced. Prompts are verbatim. The AI's design choices were reviewed and accepted by me before the build.

The application's own runtime prompts to Llama 3.3 (the system prompts the agent sends to Workers AI) are in [`src/llm.ts`](src/llm.ts) and summarized at the end.

---

## 1. Deciding whether to build a project

> Here is a new section of the application. I have a GitHub account, but my project has not yet been uploaded. Should I build it and add it before I submit my application?
>
> Optional Assignment: Please share GitHub repo URL for the project here
> We plan to fast track candidates who complete an assignment to build a type of AI-powered application on Cloudflare. An AI-powered application should include the following components:
>
> * LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice
> * Workflow / coordination (recommend using Workflows, Workers or Durable Objects)
> * User input via chat or voice (recommend using Pages or Realtime)
> * Memory or state
>
> Find additional documentation here.
> Note: AI-assisted coding is encouraged, but you have to submit prompt history.

**Result:** The AI recommended building it with a time limit, and proposed a first idea: a decommission and chain-of-custody assistant (Pages chat, Llama 3.3, a Workflow for custody steps, a Durable Object per site, mock data only).

## 2. Setting the requirements

> My GitHub repo URL will need to be shared for this project.
>
> This AI-powered application should include the following components:
>
> * LLM using Workers AI
> * Workflow / coordination using Workflows
> * User input via chat using Pages and Realtime
> * Memory or state
>
> Coding will be AI-assited
> Track and document all prompt history

**Result:** The AI checked current package versions and the Workflows and Workers AI type definitions, confirmed Llama 3.3 supports JSON mode on Workers AI, and confirmed in Cloudflare's docs that Realtime is the WebRTC voice and video product while real-time text chat runs over WebSockets on Durable Objects. It started scaffolding the repo.

## 3. Choosing the strongest project

> Is the DC Ops decommission assistant project the most impressive and usable project for this role? What other projects may be more helpful for the role and could be seen as an impressive idea?

**Result:** The AI compared five options (break-fix and RMA agent, decommission assistant, new-site bring-up tracker, on-call incident copilot, colo vendor scorecard) on fit with a data center operations manager role, demo impact, natural use of the four required components, and time to build. It recommended the break-fix and RMA agent because production hardware availability (break/fix, repairs, RMAs, spares) is the core accountability of the role, and the repair process fits Workflows naturally: steps that wait days for a vendor part, with an SLA timeout that escalates.

## 4. Building it

> Yes, switch to the break-fix and RMA agent and start building.

**Result:** The AI built the project in this order:

1. **Config and types**: `wrangler.jsonc` with Workers AI, a SQLite-backed Durable Object, a Workflow, static assets, and a demo SLA variable; generated `Env` types with `wrangler types`.
2. **Deterministic logic** (`src/logic.ts`): asset matching by serial, hostname, or rack and U (including multi-U GPU nodes); keyword fallback for the failed part; availability, MTTR, and vendor SLA calculations; picking which repair an update belongs to.
3. **Mock data** (`src/data.ts`): one fictional site, 35 servers in 4 racks (compute and 8-GPU nodes), spares with PSUs and GPUs at zero to force the RMA path, and three closed repairs so MTTR has history.
4. **LLM layer** (`src/llm.ts`): intent extraction with a JSON schema, a facts-only answer prompt for status questions, and a rule-based fallback parser so the app works when Workers AI can't be reached.
5. **Durable Object** (`src/site.ts`): SQLite tables, seeding, WebSocket chat with broadcast to all viewers, chat history as LLM memory, a follow-up question when the part is unknown, and RPC methods the Workflow calls for each step.
6. **Workflow** (`src/workflow.ts`): verify, spare or RMA, `waitForEvent` with an SLA timeout and escalation, replacement and validation with one retry, then close or escalate.
7. **UI** (`pages/`): chat, demo prompts, metrics, open repair cards with step buttons, live SLA countdowns, rack view, spares, and recent closures.
8. **Verification**: 18 unit tests, a TypeScript check, a `wrangler deploy --dry-run` to confirm bindings, an end-to-end run against `wrangler dev` covering every path, and a headless browser screenshot to check the UI. After the end-to-end run, the AI improved one reply: naming the server it could not find in DCIM instead of asking generically.

---

## Runtime prompts used by the agent

Both live in `src/llm.ts`.

**Intent extraction** (system prompt, Llama 3.3, JSON schema mode, temperature 0): tells the model it is the break-fix assistant for the site, asks it to classify the engineer's latest message as `report_failure`, `step_update`, `status_question`, or `other`, extract the server (hostname, rack and U, or serial), symptom, suspected part, workflow step, and repair ID, and to never invent repair numbers, counts, or statuses. The list of open repairs is included so the model can match updates to the right repair.

**Status answers** (system prompt, temperature 0.2): "You answer questions from data center engineers. Use ONLY the facts provided. Do not invent or recalculate numbers. Answer in 1-3 short sentences." The facts are computed by the Durable Object before the call.

---

## Further prompts

Prompts added after the initial build are recorded below.

## 5. Fixing a misclassified failure report found in live testing

After deploying to Cloudflare, I tested the live app and pasted the chat transcript back to the AI:

> sea04-r12-u18 won't POST, amber light on PSU2
> 03:38 PM
> There are no spare PSUs available on site. The server sea04-r12-u18 is experiencing a problem with PSU2, indicated by an amber light and failure to POST.
> 03:38 PM
> What's our availability and which repairs are open?
> 03:39 PM
> The availability at Site SEA04 is 100%. There are 0 open repairs and 0 open vendor SLA breaches.
> 03:39 PM

**Result:** The AI diagnosed that Llama 3.3 had classified the failure report as a status question, so the agent answered from the spares list and never started a repair workflow. It made two changes in `src/llm.ts`:

1. **Few-shot examples and a clearer rule in the intent prompt**: a message that names a server and describes a symptom is always a failure report.
2. **A deterministic check on the model's output** (`reconcileIntent`): if the message names a server, has no repair-step words, and isn't phrased as a question, the agent treats it as a failure report whatever the model returned, and fills any fields the model missed from the rule-based parser. This follows the project's principle that code validates the model before the agent acts.

It added four unit tests, including the exact message from the live transcript (22 tests passing).
