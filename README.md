# cf_ai_breakfix_rma_agent

An AI-powered break-fix and RMA agent for data center operations, built on Cloudflare.

![Demo: an engineer reports a PSU failure in chat; the agent opens a vendor RMA with an SLA clock, locates the server among 20 cabinets, and walks the repair to validated; the site menu switches to SFO02 with its 42 RU cabinets and six GPU cluster cabinets, each with GPU servers and CPU nodes; a GPU failure opens an NVIDIA RMA and pages on-call; one button produces the weekly business review and vendor scorecard with CSV and Google Sheets export; the report is emailed and scheduled weekly; and the Admin page lists, edits, and removes the emailed reports](docs/demo.gif)

*42-second walkthrough, recorded on a local build with the mock sites (email delivery is simulated there). Try it live at the link below.*

On-site engineers report hardware failures in plain language ("sea04-r12-u18 won't POST, amber light on PSU2"). The agent finds the server in the DCIM record, checks on-site spares, opens a vendor RMA when there is no spare, holds the vendor to its SLA, and walks the repair through replacement and validation until the server is back in service. Everyone watching the site sees availability, open repairs, SLA timers, and spares update in real time. One click produces a weekly business review with a vendor scorecard, and an ad-hoc report covers any date range.

All data is mock data for three fictional sites (SEA04, SJC01, SFO02). No real company data, serials, or credentials.

**Live demo:** https://cf-ai-breakfix-rma-agent.pages.dev (chat UI on Cloudflare Pages). **Worker API:** https://cf-ai-breakfix-rma-agent.kielsemail.workers.dev

## Why this problem

Production hardware availability depends on how fast a failed server goes from "down" to "validated and back in service." In most operations, that path is spread across chat threads, tickets, vendor emails, and spreadsheets, so nobody can see where each repair is stuck. This agent puts the whole break-fix loop in one place:

- **One record per repair** with a timestamped audit trail, tied to the asset's DCIM record.
- **Spares first, RMA second**: uses an on-site spare when there is one, otherwise opens an RMA.
- **An SLA for every waiting stage, set in the UI**: vendor part delivery, on-site replacement, and validation each have their own clock. When one runs out, the workflow escalates to the right owner (vendor account team or site lead) and keeps going, and the repair keeps a record of which SLAs it missed.
- **Notifications that reach the owner who can act**: a warning at 75% of each stage's SLA so most breaches never happen, escalations routed to the vendor or site lead, pages only for urgent events (a GPU node down), and pages that close themselves when the repair is fixed.
- **Validation before closeout**: a failed validation loops back once, then escalates to vendor engineering.
- **Metrics computed in code**: availability, MTTR, and SLA breaches are calculated from the records, never estimated by the LLM.

## What this means for a data center operations team

The gaps are familiar in any large operation: nobody can see where a failed server is stuck, vendors are managed by memory and email, and the same repair process has run unchanged for years. This is what the tool changes, and how you would know it worked.

| The gap | What the tool does about it | The number to watch |
|---|---|---|
| **Repairs are invisible between "down" and "back in service."** The state lives in chat threads, tickets, and vendor emails. | One record per repair, tied to the DCIM asset, with a timestamped trail. Everyone on the site sees open repairs, stage, owner, and the SLA clock update live, and **Locate in rack** takes a technician to the exact U position. | Open repairs by stage, with SLA time left |
| **Vendors are held to promises nobody measured.** | Every waiting stage (vendor part delivery, on-site replacement, validation) has its own SLA. The weekly report ends in a **vendor scorecard**: repairs per 100 devices, RMAs on time and late, average part delivery, MTTR, and a rating. | RMA on-time rate and average part delivery, per vendor |
| **Breaches are found after the fact.** | A warning goes out at 75% of a stage's SLA, so most breaches never happen. A breach escalates to the person who can act (the vendor's account team, or the site lead) and the workflow keeps going. Pages are reserved for urgent events, and close themselves when the repair is fixed. | SLA breaches per week, by stage and vendor |
| **Spare-or-RMA is decided ad hoc.** | The agent uses an on-site spare when one exists and opens an RMA when it does not (a part on backorder goes straight to RMA). **Repairs by part** and **spares on site** show what to stock before the next failure. | Repairs by part; parts at zero spares |
| **Weekly reviews are hand-built, and leadership cannot tell which numbers to trust.** | One click produces the weekly business review (availability, time to repair, repairs by part, SLA by vendor) or an ad-hoc range, exported to CSV or Google Sheets or emailed on a schedule. **Code computes every figure; the AI only writes the summary, and the summary is checked against the numbers.** If it cites one that is not in the data, the report falls back to a plain template. | Availability and MTTR, computed from the records, never estimated |
| **Process knowledge sits in a few heads.** | The repair path is explicit and the same on every site: verify the asset, spare or RMA, wait for the part, replace, validate (a failed validation loops back once, then escalates to vendor engineering). Each repair keeps its audit trail. | Escalations per vendor |

**What it is not.** It is a working reference build on mock data for three fictional sites, not a replacement for a DCIM, a ticketing system, or vendor portals. The agent reads the DCIM record and does not write back to it, and vendor RMAs are simulated. The design choices that matter for a real rollout are already in place: the AI never decides a number, every waiting stage runs in a workflow with a timeout, and every notification is written to an outbox before it is delivered, with retries.

**How I would roll it out.**
1. **Read-only first.** Sync assets from the DCIM (dcTrack or NetBox) on a schedule and run the agent beside the current process for one site, so its availability and MTTR can be compared with the numbers the team already trusts.
2. **Close the loop with vendors.** Open RMAs through vendor APIs or the vendor mailbox, pull part tracking, and set contractual SLAs per vendor instead of one target per stage.
3. **Then scale.** Put the UI behind Cloudflare Access with per-site roles, and add sites one at a time. Each site is its own Durable Object, so one site's load or outage does not touch another's.

## How it meets the assignment

| Requirement | Implementation |
|---|---|
| LLM | Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, in JSON mode to turn chat messages into structured intents (`src/llm.ts`). A second call answers status questions using only facts computed in code. |
| Workflow / coordination | Cloudflare Workflows. One durable `RepairWorkflow` instance per repair: verify asset, spare or RMA, then wait for the part, the replacement, and the validation result, each within its own SLA (`step.waitForEvent` with a timeout that escalates on breach), then close (`src/workflow.ts`). |
| User input via chat | A chat UI deployed to Cloudflare Pages (`pages/`). Messages and live updates travel over a WebSocket to the site's Durable Object (WebSocket Hibernation API), so every viewer sees changes in real time. |
| Memory or state | One Durable Object per site with SQLite storage (`src/site.ts`): DCIM asset records, spares, repairs, the audit trail, SLA targets, the notification outbox, and chat history used as conversation memory for the LLM. Its alarm schedules SLA warnings and delivery retries. |

## Architecture

```mermaid
flowchart LR
  UI["Pages chat UI<br/>(pages/)"] -- "WebSocket (real time)" --> W["Worker<br/>(src/index.ts)"]
  W --> DO["SiteAgent Durable Object<br/>SQLite: assets, spares,<br/>repairs, audit trail, chat"]
  DO -- "intent extraction,<br/>status answers" --> AI["Workers AI<br/>Llama 3.3"]
  DO -- "create instance /<br/>sendEvent" --> WF["RepairWorkflow<br/>(one per repair)"]
  WF -- "RPC: verify, reserve spare,<br/>open RMA, escalate, close" --> DO
  DO -- "broadcast state" --> UI
```

**Division of labor:** the LLM interprets what the engineer said and phrases answers. It never decides an outcome or produces a number. The Durable Object holds the source of truth, the Workflow enforces the process, and every metric comes from code (`src/logic.ts`, unit tested).

### Repair workflow

```mermaid
flowchart TD
  A[Engineer reports failure in chat] --> B[Verify asset in DCIM, mark in repair]
  B --> C{Spare on site?}
  C -- yes --> D[Reserve spare]
  C -- no --> E[Open vendor RMA]
  E --> F{Part arrives within SLA?}
  F -- no --> G[Escalate SLA breach to vendor] --> H[Wait for part]
  F -- yes --> I
  H --> I[Part on site]
  D --> J[Wait: part replaced]
  I --> J
  J --> K{Validation passed?}
  K -- yes --> L[Close: back in service, MTTR recorded]
  K -- "no (first time)" --> J
  K -- "no (second time)" --> M[Escalate to vendor engineering, asset stays down]
```

**Telling the agent what happened.** A step moves a repair forward and cannot be undone, so the agent only records one when the engineer's words say it happened: "the part arrived", "swapped the PSU", "burn-in passed". The model classifies the message, but a deterministic check (`assertedStep` in `src/logic.ts`) decides, so "I contacted the supplier", "the ETA is 48 hours", "not on site yet", "PSU needs to be replaced", and questions such as "did the part arrive?" never advance a repair. Information that is not a step (the vendor was contacted, an ETA, a tracking number, a delay) is saved as a note on the repair's timeline, left in place, and used when someone asks about the repair later. If the model thought a message meant a step but the words did not say so, the agent says it did not move the repair and what to say when it has happened.

## DCIM data and rack elevations

![Rack elevations](docs/elevations.png)

The asset records, and the rack elevations drawn from them, come from a dcTrack-style DCIM export (`src/dcim.ts`). Each device carries the DCIM fields **Name**, **Class**, **Row**, **Serial Number**, **IP Address**, **Hostname**, **Cabinet**, **U Position**, **RU Height**, **Make**, **Model**, and **Warranty End**. The demo site starts from a mock export (`mockDcimExport` in `src/data.ts`) that goes through the same importer as a real one.

**SEA04 is a 20-cabinet hall** (48 RU each, 271 devices) in two rows, laid out the way a production site grows:

| Row | Cabinets | Role | Devices |
|---|---|---|---|
| A | R01 | Network core | 8 fiber patch panels, 2 Arista core switches, management switch, Raritan KVM, Lantronix console |
| A | R02-R05 | CPU compute | 14x Cloudflare Gen 12 nodes (2U1N) each; R02-R03 are the oldest batch, out of warranty |
| A | R06 | Storage | 8x Dell PowerEdge R7625 NVMe (2U) |
| A | R07-R10 | GPU pod 1 | 4x NVIDIA DGX H100 (8U) each: 16 DGX, 128 GPUs; plus 4x Gen 13 CPU nodes (U1-8) each |
| B | R11, R14-R16 | GPU pod 2 | 4x Supermicro SYS-821GE-TNHR 8-GPU H100 (8U) each: 16 servers, 128 GPUs; plus 4x Gen 13 CPU nodes (U1-8) each |
| B | R12 | CPU compute | 14x Gen 12 nodes |
| B | R13 | Storage and management | 2x QM9700 InfiniBand spines, 2x Arista Ethernet spines, management switch, KVM, console, 4x R7625 NVMe, 2x Gen 13 head nodes |
| B | R17-R18 | CPU compute | Newest racks, still being filled: 10x Gen 13 nodes each |
| B | R19 | Storage | 8x Dell R7625 NVMe |
| B | R20 | Expansion | Network and console in place, 2 head nodes, the rest reserved |

The GPU cabinets also hold Gen 13 CPU nodes in the rack units under the console server (4 per cabinet in SEA04, 2 in SFO02): the cluster's data preparation, login, and services nodes, so each GPU pod has CPU compute beside its GPU servers. They are ordinary Gen 13 nodes, so repairs, spares, and RMAs on them work like any other.

Every compute, GPU, and storage cabinet has its top-of-rack network at the top: a fiber patch panel, an Arista ToR, an NVIDIA QM9700 InfiniBand leaf in GPU cabinets, and an Arista management switch.

The site also starts with ten closed repairs from the last month, spread across the hall and across vendors and device classes: five in the last week, so the weekly report has something to show (a PSU RMA on a Gen 12 node, an NVMe drive, a GPU RMA on a Supermicro server and another on a DGX where each vendor missed its delivery SLA, and a DIMM), and five earlier (an InfiniBand leaf optic in R10, an NVMe drive in R13, a DIMM in R03, a fan in a Supermicro GPU server in R15, and a head node power supply RMA in R13). **Recently closed** and MTTR are meaningful on first load. Each closed repair shows the device's DCIM Name and class, the symptom, make and model, spare or RMA number, time to repair, and any SLA it missed.

Device classes (DCIM **Class**): GPU Server, Server, Storage, Network, Management, and Passive. Passive items such as patch panels have no hostname or IP, can't be opened as repairs, and don't count toward availability. Makes and models are real products used to make the layout realistic; serials, names, and IPs are fictional.

- **All 20 cabinets in one scrolling strip, grouped by row.** Scroll sideways (trackpad, shift and mouse wheel, or the arrow buttons), or pick a cabinet from **Jump to**; the strip shows which cabinets are in view, and keeps its place when updates arrive. Each open repair has **Locate in rack**, which scrolls to the device and flashes it.

![Row B of the rack elevations](docs/elevations-row-b.png)

- **48 RU cabinets**, with RU numbers up the left side (1 at the bottom). Each device sits at its U Position and spans its RU Height; empty RUs show as open slots. Each cabinet is labeled with its role (GPU compute, CPU compute, storage and management).
- **Color shows the device class** (GPU, CPU, storage, network, management, passive); a thick amber or red left edge and a dot show a device in repair or down.
- **Highlight by class**: click classes in the legend to highlight those devices in every cabinet and fade the rest (pick several, or **Show all classes** to clear). Each class shows its device count and how many are out of service, for example Network: 13, 1 out.
- **Find a cabinet or device**: the search box above the label menu matches a cabinet (`R12`, `SFO02-R12`) or anything a device carries: name, serial, IP (or part of one), hostname, make, model, class, U position, or status. Several words must all match (`gpu r15`). Matches stay lit, everything else dims, cabinets with a match are outlined, and the view jumps to the first match; **Enter** (or the arrows) steps through the rest and **Escape** clears it. It combines with the device-class highlight.
- **Device label** defaults to the DCIM **Name**; the menu to the right of the racks switches every label to **Serial Number**, **IP Address**, **Hostname**, **Make**, or **Model**. The choice is remembered in the browser. Hover a device for all of its fields, or focus it with the keyboard; if its label (or the model line under it) is cut off with an ellipsis, the full label appears at once beside the device, with its details, and goes away when you move off it, scroll, or press Escape. Labels that fit are left alone. Click a device to start a report about it.
- **Engineers can name a device any way the DCIM knows it**: hostname, serial, Name (`SEA04-R12-NODE09`, `SEA04-R13-IBSPINE01`), management IP (`10.40.12.18`), or cabinet and U.
- **Imports are validated before anything changes**: required fields, U Position and RU Height within 1 to 48, nothing running past the top of a 48 RU rack, no overlapping devices in a cabinet, no duplicate Names, serials, or hostnames, valid IPv4 addresses and dates. Any error rejects the whole import, and imports are refused while repairs are open so no repair loses its record.

Replacing a site's records is an admin action. Set an admin token as a Worker secret, and the import then requires it (without one, the endpoint is open, which is fine for local development only). Imports are limited to 500 items and 120 characters per field.

```bash
npx wrangler secret put ADMIN_TOKEN
curl -X POST https://<your-worker>/api/sites/SEA04/dcim \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"source":"dcTrack export 2026-12-10","items":[{"Name":"SEA04-R12-NODE01","Class":"Server","Serial Number":"SN-SEA040001","IP Address":"10.40.12.2","Hostname":"sea04-r12-u2","Cabinet":"SEA04-R12","U Position":2,"RU Height":2,"Make":"Cloudflare","Model":"Gen 12 2U1N (single socket, 2U chassis)","Warranty End":"2026-06-30"}]}'
```

**Production next step:** a scheduled sync (a Cron Trigger) that pulls items from the dcTrack REST API, runs them through the same validation, and writes repair status changes back to DCIM.

### Three sites

Pick a site from the **Site** menu above the cabinet jump menu. Each site is its own Durable Object, with its own devices, repairs, spares, SLAs, reports, and email list, and the choice is in the address (`?site=SJC01`), so a link opens that site. The Admin page follows the same choice.

| Site | Cabinets | Devices | What is in it |
|---|---|---|---|
| SEA04 (Seattle) | 20 x 48 RU | 271 | Gen 12 and Gen 13 compute, storage, and two GPU pods (above) |
| SJC01 (San Jose) | 10 x 42 RU | 192 | Network core, 3 cabinets of Gen 12 nodes, 6 of Gen 13 nodes (the newest, R10, is part filled) |
| SFO02 (San Francisco) | 16 x 42 RU | 264 | Network core with InfiniBand and Ethernet spines, 2 Gen 12 and 7 Gen 13 compute cabinets (R10 part filled), and **6 GPU cluster cabinets** (R11-R13 NVIDIA DGX H100, R14-R16 Supermicro 8-GPU H100; 24 servers, 192 GPUs, plus 2 Gen 13 CPU nodes in each GPU cabinet) |

SJC01 and SFO02 compute cabinets follow the 42 RU rack elevation example: two ToR switches (U41-42), an out-of-band management switch (U40), two fiber patch panels (U38-39), 8 x 2U nodes in U22-37, U20-21 open for airflow and the colocation power budget, 8 x 2U nodes in U4-19, and U1-3 left for power whips (the PDUs are zero-U). Cabinet height is per site (`src/sites.ts`), and the DCIM import checks devices against that site's height.

The nodes are Cloudflare's 2U1N homogeneous servers, and SEA04's CPU compute and head nodes use them too (Gen 12 in R02-R05 and R12, Gen 13 in R17-R18 and the head nodes); its GPU servers and NVMe storage keep their Dell, NVIDIA, and Supermicro models. Gen 13 uses the published configuration: one AMD EPYC 9965 (192 cores), 768 GB DDR5, 3 x 7.68 TB E1.S NVMe, and dual 100 GbE. The Gen 12 post gives the 2U1N chassis but no final configuration, so Gen 12 nodes are labeled by generation only. Neither post names the chassis maker, so "Cloudflare" is the vendor used for RMAs; change `GEN12` and `GEN13` in `src/data.ts` to use a real one.

## Notifications

Every event is routed by a small, unit-tested rule set (`src/notify.ts`): notify the one owner who can act, on a channel that matches the urgency, and page only when it's urgent. GPU servers and network switches are critical devices: one switch down takes many servers with it.

| When | Who | Channel | Urgency |
|---|---|---|---|
| Repair opened, part received, validated | Site team | Chat | Info |
| 75% of a stage's SLA used | Stage owner (engineer, or vendor for parts) | Chat; email to vendor | Act soon |
| Part delivery SLA missed | Vendor account team | Email + chat | Escalation |
| Replacement or validation SLA missed | Site lead | Chat mention | Escalation |
| GPU server or network switch down, or its SLA missed; any second validation failure | On-call manager | Page (auto-resolves when fixed) | Urgent |

**How it works:**
- **75% warnings** are scheduled with a Durable Object alarm, one per site, set to the next warning that's due. A stage gets one warning; a stage that has already breached gets none.
- **Outbox delivery**: each notification is written to the site's SQLite outbox first, then sent. A failed send retries up to 3 times from the same alarm (30 s, then 60 s), so a chat outage never holds up a repair.
- **Pages close themselves**: when a repair that paged on-call is resolved, a resolve notification goes to the same on-call target.
- **Simulated by default**: every message is routed and logged in the Notifications panel, so the demo needs no accounts. To post chat messages and pages to Slack for real, add an incoming webhook as a Worker secret (never in code):

  ```bash
  npx wrangler secret put SLACK_WEBHOOK_URL
  ```

  Email stays simulated in this demo.

**Production next steps:** PagerDuty Events API v2 for pages (the repair ID as the dedup key, so trigger and resolve match), a Slack bot token to keep one thread per repair, Email Workers for vendor escalations, and Cloudflare Queues for fan-out at higher volume.

## Reports: weekly business review and vendor scorecard

Click **Reports** in the header, then **Weekly report**. One click produces the last 7 days of the site, compared with the 7 days before:

- **Availability**, **time to repair** (mean and median), **repairs by part**, and **SLA performance** by stage, with the vendor-owned stage (part delivery) kept apart from the site-owned ones (replacement, validation).
- **A vendor scorecard**: repairs per vendor and per 100 devices, RMAs on time and late, on-time rate, average part delivery time, MTTR, and a rating (good at 90% on time or better, watch from 70%, poor below that).
- **A summary paragraph** at the top, and the list of repairs behind the numbers.

**Ad-hoc report**: pick a start and end date (UTC, both days included, up to 366 days) and click **Run ad-hoc report**. It has the same sections and is compared with the period of the same length just before it. **Copy as Markdown** puts the whole report on the clipboard, and **Print or save as PDF** prints only the report.

**Division of labor, again:** every number comes from code (`src/report.ts`, unit tested) and the LLM only writes the summary from them.
- The model receives a list of computed facts and is told to copy figures exactly and never calculate.
- Its paragraph is then **checked in code**: if it contains any number that isn't in the facts, it is thrown away and a summary written in code is used instead. The report says which one you are reading.
- If Workers AI is unavailable, the same fallback applies, so a report always comes back.

**How the numbers work:**
- *Availability* is time-weighted. A device counts as out from the moment its repair opens until it is resolved (an escalated repair counts as out until the end of the period), divided by all active devices times the period. Overlapping repairs on one device are merged, and patch panels are excluded.
- *Part delivery on time* is the share of RMAs whose part arrived inside the part delivery SLA, over RMAs whose outcome is known (part arrived, or SLA already missed). RMAs still waiting inside the SLA are shown separately. The arrival time is recorded when the engineer reports the part received.
- *Repairs* are attributed to the vendor of the failed device. Cancelled repairs are left out.

**Export to CSV and Google Sheets:** every report has an **Export** row.
- **Download CSV** saves the whole report as one file (a title block, then each table under its own heading). Numbers are real numbers, in minutes and percent, so a spreadsheet can calculate with them.
- **Copy for Google Sheets** copies the whole report as tab-separated text. Click **Open a new Google Sheet**, click cell A1, and paste: every table lands in its own cells.
- **Keep a Google Sheet up to date** gives an `=IMPORTDATA("...")` formula for one table (the vendor scorecard, key numbers, parts, SLAs, repairs) or the whole report. Paste it into a cell and Google pulls the figures from the Worker, refreshing about once an hour; the weekly version always shows the last 7 days. Google fetches the link from its own servers, so this works against the deployed Worker, not `localhost`.
- Exports hold the figures only, not the written summary, and make no AI call. Text that starts with `=`, `+`, `-`, or `@` (device names come from a DCIM import) gets a leading apostrophe so a spreadsheet never reads it as a formula.
- Direct creation of a Google Sheet in your Drive needs Google sign-in (OAuth), which this demo avoids so reviewers need no accounts. It is listed under next steps.

The report is also available over HTTP (see the API table). Reports are computed from the repair records the site already keeps, so there is nothing extra to maintain.

## Emailed reports and the Admin page

In the **Reports** panel, **Email the report to** sends the current weekly report to an address. Tick **Also send it automatically every week** to pick a day, an hour, and a time zone; the report then goes out on that day, covering the 7 days before it. Each email starts with a **View this report online** button (and a plain-text link) that opens the dashboard for that site, runs the same date range, and shows the report with the CSV and Sheets export; it needs `APP_URL` set in `wrangler.jsonc`. People can unsubscribe from any email, and an administrator can see and change everything on the **Admin** page (`admin.html`, linked in the header).

**Admin page:** lists every address with its weekly setting, day, time, time zone, next and last send. The administrator can change those settings, send a report now, remove an address, add an address directly (no confirmation email), turn public sign-up on or off, and see the recent email log. Sign in with the `ADMIN_TOKEN` secret; it is kept for the browser tab only.

**How it stays safe:**
- **Admin API closed by default.** It needs `Authorization: Bearer <ADMIN_TOKEN>`. If no token is set, it answers 503 on any deployed address and is open only on `localhost`, so a deployed Worker never exposes the list by accident. Set it with `npx wrangler secret put ADMIN_TOKEN`.
- **No mail to strangers.** With live delivery, a new address (or a change to its weekly schedule) waits for the person to click a confirmation link in their own inbox. The links open a page with a button, so mail scanners that prefetch links cannot confirm or unsubscribe anyone. Public sign-up is limited to 40 emails a day per site, 3 reports a day per address, one confirmation an hour per address, and 100 addresses; unconfirmed addresses are dropped after 7 days.
- **Sends are exact.** The weekly time is computed in the chosen zone, including daylight saving changes and half-hour zones. The next time is booked before the send, so a crash cannot send twice; a failed send is retried every 15 minutes, up to 3 times. One report and one summary are built for everyone due at the same moment. Report emails escape every value.
- The list survives **Reset demo**.

**Delivery** uses the [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) `send_email` binding. Until it is set up, delivery is **simulated**: the email is logged (and shown on the Admin page) and nothing leaves the Worker, so the whole feature can be tried with no domain. To send for real:
1. Onboard a domain you own under Email Service in the Cloudflare dashboard.
2. In `wrangler.jsonc`, uncomment `"send_email": [{ "name": "EMAIL" }]` and set `EMAIL_FROM` (an address on that domain). Optionally set `PUBLIC_API_URL` if the Worker is served from a custom domain.
3. `npx wrangler secret put ADMIN_TOKEN`, then `npm run deploy`.

On the Workers Free plan, Cloudflare only delivers to verified destination addresses in your account; sending to any address needs Workers Paid. Delivery errors are shown on the Admin page in plain words.

## Try it

Two demo paths, both available as one-click prompts in the UI:

1. **RMA path**: `sea04-r12-u18 won't POST, amber light on PSU2`. There are no PSU spares on site, so the workflow opens an RMA with a 5-minute demo part-delivery SLA. Wait it out to see the automatic escalation, or click **RMA part arrived**, then **Part replaced**, then **Validation passed**.
2. **Spare path**: `rack 12 U6 is throwing uncorrectable ECC errors on DIMM B2`. A DIMM spare is reserved right away and the spare count drops.
3. **GPU page path**: `sea04-r10-u10 GPU 3 fell off the bus, Xid 79`. A DGX H100 is critical, so on-call is paged (see the Notifications panel) and an RMA opens with NVIDIA; the page closes itself when the repair is validated.
4. **Network path**: `SEA04-R13-IBSPINE01 port 12 has low light levels and is flapping`. An InfiniBand spine is critical, so on-call is paged, and an optic spare is reserved.
5. **Passive device**: `SEA04-R12-FPP01 has a cracked connector`. The agent explains that a patch panel has no parts to replace and asks for the device on the other end of the link.
6. **Reports**: click **Reports**, then **Weekly report**. The seeded history includes two vendors (NVIDIA and Supermicro) that missed their part delivery SLA, so the scorecard has something to flag. Resolve one of the repairs above, run the report again, and the numbers move. For a longer view, set the dates and click **Run ad-hoc report**.

Open **SLA settings** to change the target for each stage in minutes, hours, or days (for example 1 minute to see an escalation right away, or 4 hours for a realistic vendor SLA), up to 7 days. New targets apply to stages that start after you save; a running stage keeps the target it started with, and the countdown on its card matches what the workflow enforces.

You can type the updates instead of clicking ("the RMA part arrived", "swapped it", "burn-in passed"), report a failure without a part ("sea04-r10-u4 is acting weird") and answer the follow-up, or ask "What's our availability and which repairs are open?" Click any server in the rack view to start a message about it.

## Run locally

Requirements: Node.js 20+ and a Cloudflare account.

```bash
npm install
npx wrangler login        # Workers AI runs on Cloudflare even in local dev
npm run dev               # http://localhost:8787 serves the UI and the API on one origin
```

Without a Cloudflare login, the agent still runs: if Workers AI can't be reached, a rule-based parser (`fallbackIntent` in `src/llm.ts`) handles the same messages, so the workflow, state, and UI can be tested offline.

## Deploy

```bash
npm run deploy                     # Worker, Durable Object, Workflow, and Workers AI binding
# Set window.AGENT_API in pages/config.js to the Worker URL printed above, then:
npm run deploy:pages               # chat UI on Cloudflare Pages
```

SLA targets start at 5 minutes for part delivery and 10 minutes each for replacement and validation, short enough to see escalations in a demo. Change them in the UI under **SLA settings**; they are stored per site and survive demo resets. Usage of Workers AI, Workflows, and Durable Objects counts against your Cloudflare plan's limits.

## API

| Method | Path | Purpose |
|---|---|---|
| GET (WebSocket) | `/api/sites/:site/ws` | Real-time chat and state. Send `{"type":"chat","text":"..."}` or `{"type":"action","repairId":"R-0004","event":"part_replaced"}`. |
| GET | `/api/sites/:site/state` | Current site state as JSON. |
| POST | `/api/sites/:site/chat` | `{"text":"..."}`, returns the agent's reply. Handy for testing with curl. Over the per-site rate limit it returns 429 with a `Retry-After` header and `limited: true`. |
| POST | `/api/sites/:site/dcim` | `{"source":"...","items":[...]}` or a bare list of dcTrack-style items. Validates, then replaces the site's device records. |
| POST | `/api/sites/:site/sla` | `{"awaiting_part":240,"awaiting_replacement":120,"awaiting_validation":60}` in minutes (1 to 10080). Same as the SLA settings panel. |
| POST | `/api/sites/:site/report` | With no body: the weekly report (last 7 days). With `{"from":"2026-12-01","to":"2026-12-10"}` (UTC dates, up to 366 days): an ad-hoc report. Returns `report` (all numbers), `summary`, `summary_source` (`llm` or `template`), and `markdown`; 429 with `Retry-After` when the AI summary is requested too often. |
| GET | `/api/sites/:site/report.csv` | The report figures as a spreadsheet file, with no AI call. Query: `from` and `to` (UTC dates; omit both for the last 7 days), `section` (`all`, `summary`, `parts`, `sla`, `vendors`, `repairs`), `format` (`csv` or `tsv`), `download=1` to send it as a file. Use it from Google Sheets with `=IMPORTDATA("https://<your-worker>/api/sites/SEA04/report.csv?section=vendors")`. |
| POST | `/api/sites/:site/email-reports` | Email the report: `{"email","weekly":true,"day":1,"hour":8,"tz":"America/Los_Angeles","send_now":true}` (`day` 0 = Sunday). With live delivery a new address gets a confirmation email first. |
| GET, POST | `/api/sites/:site/email-reports/confirm?token=` and `/unsubscribe?token=` | The links in emails: a page with a button; the POST does the action. |
| GET, POST | `/api/sites/:site/admin/email-reports` | Admin (Bearer `ADMIN_TOKEN`). GET lists addresses, settings, delivery mode, and the log; POST adds a confirmed address. |
| POST, PATCH, DELETE | `/api/sites/:site/admin/email-reports/:id` | Admin. Change `weekly_enabled`, `day`, `hour`, `tz`; or remove the address. `POST .../:id/send` sends now; `POST .../settings` with `{"public_signups":false}` turns off public sign-up. |
| POST | `/api/sites/:site/reset` | Restores the mock site and cancels open repair workflows. |

Workflow events: `part_received`, `part_replaced`, `validation_result` (`{"passed": true|false}`). WebSocket clients can also send `{"type":"set_sla","targets":{...}}`.

## Tests

```bash
npm test          # Vitest: which messages count as a repair step, the chat and report rate limits, DCIM import validation, asset matching, intent checks, metrics, SLA math, notification routing, report calculations, the summary number check, and CSV and TSV export
npm run typecheck
```

End-to-end regression against `wrangler dev` (29 checks): every demo prompt, chat and button repair steps, a failed then passed validation, two failures escalating with a page, SLA warnings and breaches, page auto-resolve, a missing-part follow-up, an ambiguous update, unknown servers, model names that look like rack numbers, and DCIM imports (unauthorized, refused with open repairs, overlapping, valid). A browser regression (66 checks) covers the chat, all three sites, the rack elevations and hover tooltip, reports and exports, the email form, the Admin page, and the print view, at desktop and phone widths (down to 320 px), with no console errors. Failure paths are handled: a chat or step error always gets a plain answer instead of a hung "Thinking…", a repair whose workflow can't start is cancelled, and a workflow that stops (for example, no update for 7 days after an escalation) closes its repair as escalated with the reason.

## Project layout

```
src/index.ts     Worker router: WebSocket and HTTP API to the site's Durable Object
src/site.ts      SiteAgent Durable Object: SQLite state, chat handling, RPC steps for the workflow
src/workflow.ts  RepairWorkflow: the durable repair process
src/llm.ts       Workers AI prompts, JSON schema, and the offline fallback parser
src/notify.ts    Notification routing rules and 75% warning timing (unit tested)
src/dcim.ts      DCIM export import and validation: fields, 48 RU limit, overlaps (unit tested)
src/logic.ts     Deterministic logic and metrics (unit tested)
src/report.ts    Weekly and ad-hoc report calculations, vendor scorecard, summary number check (unit tested)
src/schedule.ts  Weekly send times in any time zone, DST-safe, and retry planning (unit tested)
src/email.ts     Report and confirmation emails, address checks, delivery through the send_email binding (unit tested)
src/email-routes.ts, src/http.ts  Email routes, confirm and unsubscribe pages, admin access check
src/data.ts      Mock DCIM exports for the three sites, spares, and repair history
src/sites.ts     The site list and each site's cabinet height
pages/           Chat UI and Admin page (Cloudflare Pages)
test/            Vitest unit tests
PROMPTS.md       AI-assisted development prompt history
```

## Limitations and next steps

- The chat, SLA settings, and Reset demo are open to anyone with the link, so reviewers can try everything; only the DCIM import is protected (by `ADMIN_TOKEN`). The two calls that use Workers AI are rate-limited per site so the demo cannot use up the AI quota or be drowned out: 10 chat messages a minute and 100 an hour, and 6 AI report summaries a minute and 40 an hour. Over the limit, the sender is told how long to wait, and the message is not stored or sent to the AI. The caps are set by `CHAT_PER_MINUTE` and `CHAT_PER_HOUR` (Worker variables); the CSV export and the weekly emails are not limited. A production version would sit behind Cloudflare Access with per-site roles.
- Vendor RMAs are simulated. Next step: open RMAs through vendor APIs and pull tracking for the part.
- SLA targets are per site and per stage, so the vendor scorecard rates every vendor against the same part delivery target. Next step: per-vendor contract SLAs (for example 4-hour onsite versus next business day), stored with each repair so the scorecard stays correct when contracts change.
- Google Sheets export is by paste or `IMPORTDATA` link. Next step: Google sign-in (OAuth) so the agent creates and updates a Sheet in the user's own Drive, with the sheet link posted to Slack.
- Reports are emailed weekly to the addresses on the Admin page. Next step: attach the CSV, add the list to Slack, and give each address its own site list.
- The Admin page uses one shared `ADMIN_TOKEN`. A production version would sit behind Cloudflare Access with named administrators and an audit trail.
- Availability in reports comes from repair records. Device status changes outside the repair workflow (for example a DCIM edit) are not counted.
- DCIM data comes from a mock export or the import endpoint. Next step: a scheduled sync from the dcTrack REST API (or NetBox), with repair status written back.
- Voice input through Cloudflare Realtime for hands-busy work in the cage.
- Decommission path: when a part is beyond economic repair, hand the asset to a decommission workflow with chain of custody and ITAD certificates.

## AI-assisted development

This project was built with AI assistance (Claude by Anthropic). The full prompt history is in [PROMPTS.md](PROMPTS.md).
