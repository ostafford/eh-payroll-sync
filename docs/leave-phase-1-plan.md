# Plan: leave balances, phase 1

Status: **approved 28 December 2026. Steps 0 to 9 are built, and the rehearsal passed on 28 December 2026. Next is the pull request, then the client.**

Copy each linked person's leave balances from EH Payroll into Connecteam, soon after leave is approved in EH and at least once an hour. Off by default. Leave requests are phase 2 and aren't in this plan.

"Time off repo" below means `ostafford/connecteam-eh-time-off-sync`, read only. "0007" and similar are its design decisions. This repo's own are written "ADR-0007".

## Decisions already made

| Topic | Decision |
|---|---|
| Where leave is approved | In EH. Connecteam isn't used to request leave until phase 2. |
| Triggers | EH's leave webhook, plus an hourly refresh of everyone |
| Who | Only people with a stored EH employee ID in `employee_map`. #258 isn't a prerequisite. |
| Where it runs | The same Worker, with its own queues, webhook address and module |
| Switch | `off` (default), `preview`, `on` |
| Leave types | One Connecteam type to one EH category, in a per-client file, hours only |
| Leavers | Sync through their last day (Perth date), then set the balance to 0 once |
| Negative EH balance | Show 0 |
| Plan the client needs | Connecteam Expert or higher on all three hubs |
| Testing | The rehearsal deployment, on demo accounts |

## How it works

The same flow as a whiteboard, private to the owner: https://claude.ai/artifact/LkygrbAqbWSgWkfBTnG8pS

```mermaid
flowchart TD
  A[Leave approved in EH] --> B["/webhook/eh-leave"]
  C[Cron, once an hour] --> D
  B --> D[Leave queue, one job at a time]
  D --> E[Read EH: balance, approved leave, draft pay runs, end date]
  E --> F[Read Connecteam: current balance, upcoming approved requests]
  F --> G{Different?}
  G -- no --> H[Done]
  G -- "yes, preview" --> I[Count it only]
  G -- "yes, on" --> J[Set the Connecteam balance]
  D -- retries used up --> K[Leave dead-letter queue: one grouped alert]
```

For each person and mapped leave type:

```
  EH balance (accruedAmount, with no asAtDate)
- approved EH leave not yet in a pay run     sum of (totalHours - hoursApplied)
- approved leave in pay runs that aren't finalised
- upcoming approved Connecteam requests with no overlapping EH leave   (safety net)
= balance shown in Connecteam, never below 0
```

Example: EH says 40 h, with 7.6 h approved for next month. Connecteam shows 32.4 h. EH alone would still say 40 h until the pay run is finalised.

Leave that payroll types straight into a pay run, with no approved record in EH, comes off only when the pay run is finalised.

A pay run finalised, or a draft deleted, between two reads can give a wrong figure briefly. The next hourly run corrects it.

If any read fails, nothing is written for that person. A missing EH category isn't treated as 0: it's skipped and counted.

## What comes from 0007 and its code

There is no balance sync to copy. `syncBalances()` in the time off repo is an empty stub (`src/employee.ts:17`), and so is its daily run. We bring the design and the tested API calls.

| Piece | Bring or leave | Why |
|---|---|---|
| 0007: events plus a schedule as the safety net | **Bring**, hourly instead of daily | EH approvals and pay runs both change balances |
| 0007: refresh when a pay run is finalised | **Later** | EH has a `PayRunFinalised` event, but we can't safely test one. The hourly refresh covers it |
| 0007: refresh after the sync creates EH leave | **Leave for phase 2** | Phase 1 creates no leave |
| 0007: re-read Connecteam requests just before writing | **Bring, simplified** | Requests are the last read before the write |
| 0006: the balance formula | **Bring** | EH doesn't subtract approved leave itself |
| 0003: strict one-to-one leave types, checked at setup | **Bring** | With `src/leave-types.ts` and its live check |
| 0019: EH-entered leave shows only in the balance | **Bring** | It describes phase 1 exactly |
| 0020: limited policy, hours, 0 accrual, no negatives | **Bring** | Otherwise Connecteam adds hours of its own |
| 0021: hold leave that overdraws | **Leave for phase 2** | It applies to sending leave, not to balances |
| 0018: stop at the end date, then set 0 | **Bring**, using Perth's date | |
| EH reads: balances, leave records, unfinalised pay run leave | **Bring** | Tested live. They ask for only the fields needed |
| Connecteam reads and `setBalance` | **Bring** | Tested live |
| Response readers and made-up fixtures | **Bring** | |
| Three Durable Objects (0024 to 0026) | **Leave** | One leave job at a time gives the same protection here |
| Payroll ID matching (0002) | **Leave** | `employee_map` already holds the match |
| Claims, EH markers, create, decline, poll | **Leave** | Phase 2 |

## Its own module

Everything lives in `src/leave/`. It may read `employee_map`. Onboarding code never imports it.

```
src/leave/
  settings.ts      off / preview / on. Anything unrecognised is off.
  leave-types.ts   reads clients/self/leave-types.json
  balance.ts       the formula. Pure, no network.
  eh.ts            EH reads, with timeouts and a pace limit
  connecteam.ts    Connecteam reads and setBalance, with a call reserve
  refresh.ts       one group of people: read, compare, write
  webhook.ts       checks an EH delivery and finds the person
  queue.ts         the leave queue and its dead-letter queue
  store.ts         the two leave tables
```

Existing files that change, and nothing else in the Worker:

- `src/index.ts`: one route, one line that sends leave queues to the leave module before any onboarding code, and one call at the end of the cron.
- `src/env.ts`: optional settings.
- `src/health.ts`: a `leave` section, present only when leave isn't off.
- `scripts/`: deploy config, `update.sh` and the install placeholder.

### How onboarding stays safe

- **Off means unchanged.** With leave off, the built deploy config is identical to today's. A test compares them.
- **The cron does onboarding first.** Leave runs last, inside its own error handling, and only adds jobs to its queue.
- **Queues are separate**, so a stuck leave job can't delay a sync, and leave jobs don't count in onboarding's backlog figure.
- **Connecteam calls:** onboarding pauses new approvals at 20 calls left in the minute or 200 left in the day. Leave stops at 40 left in the minute or 25% of the day.
- **EH calls:** the limit is 5 a second for the key, shared with onboarding. Leave uses at most 2 a second, and `npm run leave:preview` up to 2 more while it runs.
- **A bad or placeholder leave types file** never affects a Worker that's already running. A placeholder is fine while leave is off, and a deploy with leave turned on refuses it. A file that's missing or isn't JSON stops any deploy, before anything changes, because it couldn't be built.
- **The existing tests stay as they are.** Baseline on 26 December 2026: 1,358 passing. If one needs changing, I stop and ask. One known case: `test/runbook-teardown.test.ts` lists queues from `wrangler.jsonc`. The leave queues aren't in that file, so they get their own teardown test.

## Cloudflare

| | Needed? |
|---|---|
| New Worker | No |
| New queues | Two: `eh-payroll-sync-leave-queue` and `eh-payroll-sync-leave-dlq` |
| Durable Objects | No |
| New cron | No. The existing 1-minute cron checks whether an hour has passed |
| New database | No. Two tables in the existing one |
| New webhook route | `POST /webhook/eh-leave`. Answers 404 while leave is off |
| New secret | `EH_WEBHOOK_SECRET`, only when leave isn't off |
| New setting | `LEAVE_SYNC` in `.dev.vars` |
| Plan | Already on Workers Paid, which queues need |

- Leave queue: one job at a time (`max_concurrency: 1`), 5 retries with increasing delays. Repeating a job is safe because it overwrites the balance.
- The hourly run splits people into groups of 25, so no job runs near Cloudflare's time limit.
- `update.sh` creates the two queues before deploying, but only when leave isn't off. Deploying with a queue name that doesn't exist gives an error.
- **Turning leave off** stops the work at the next deploy. Cloudflare may keep the queue connections, so the Worker discards any leave job that arrives while off. The runbook gives the commands to remove the queues fully.

**Size check**, for 250 people and 3 leave types: 10 groups an hour, each making about 4 Connecteam reads, is about 960 a day. Onboarding's sweep uses 1,440. Balances are written only when they change. Expert allows 10,000 a day. EH takes about 2 calls per person, so an hourly run takes about 5 minutes at our pace.

### Requests in Connecteam during phase 1

Checked in the Connecteam policy settings, 28 December 2026: **no setting shows a balance and blocks requests.** "Fully visible" shows balances and allows requests. "Policy visible, balances hidden" allows requests without balances. "Hidden" removes both.

So for each synced policy:
- Visibility is **Fully visible**. Hidden would hide the balances this feature exists to show.
- **"Time off request requires admins approval" stays on.** If it's off, requests are approved automatically and the balance drops, with nothing in EH.
- Managers decline requests made in Connecteam and point the person to EH. The client tells staff this before go-live.
- The safety net covers a mistaken approval: the sync subtracts the hours and alerts the admin channel.

Whoever sets up the client confirms the first two by hand in Connecteam.

### The EH webhook

Tested 28 December 2026: `docs/research/2026-12-28-eh-leave-webhook.md`.

The delivery is only a nudge. It says who to refresh, and the job then reads the real figures from EH. Its contents are never trusted as a balance.

- Listen for all five leave events: created, updated, approved, declined and cancelled. Auto-approved leave sends only "created", so listening for approvals alone would miss it.
- Check `ms-signature` against the raw body with `EH_WEBHOOK_SECRET`, in constant time, before reading anything. Then check that `BusinessId` is ours.
- Take only `EmployeeId` from the delivery, and read the hours from EH. The body also holds the person's name and notes, so it's never logged or stored. A delivery with no recognisable employee is logged by shape only.
- `npm run leave:webhook` registers it. EH's registration list returns the secret in full, so the script never prints that response.

## Database

This repo is at `0010`, so there is one new file, **`0011_leave_balances.sql`**. Nothing is copied from the time off repo's `0001`.

| Table | Holds |
|---|---|
| `leave_person` | CT User ID, last refresh time, last result, when their balance was set to 0 after leaving |
| `leave_alert` | What was alerted and when, so it isn't repeated |

- No hours or balances are stored or logged, in line with ADR-0001.
- It only adds tables. The migration runs on every deployment at its next update, even with leave off, and onboarding never touches them.
- The hourly timer uses the existing `sync_meta` table.
- If another migration merges first, this takes the next free number.

## Build order

Each step is a failing test, then code, then a small commit on `claude/adoring-pascal-4mdzgq`. Never on main.

0. **Prove the EH webhook on the rehearsal copy.** Throwaway code, not merged. Find the event name, the delivery's shape and how it's signed. Also try the Connecteam checks marked "step 0" under Open questions. Record the results in `docs/research/`. If the webhook fails, step 7 is dropped and the rest is unaffected.
   **The pay run check** can't run in step 0, because finalising in the test business could lodge with the ATO. It happens at the client, in preview, around one of their normal pay runs. Someone runs `npm run leave:preview` just before and just after they finalise it. For a person whose leave is in that pay run, EH's balance should drop by those hours, and the figure for Connecteam should change only by any new accrual. We don't finalise anything ourselves. **Leave isn't switched on until this passes.** If it fails, the formula changes and this plan comes back for approval. An EH trial business with no ATO connection would let us check it sooner.
1. An ADR for leave living in this repo as an isolated module. It reverses the time off repo's 0014 and records the risk. New terms go in `CONTEXT.md`.
2. The switch and deploy config, with the test that "off" is identical to today.
3. Migration `0011` and the store.
4. The leave types file and its setup check, `npm run leave:check`.
5. The formula, the EH and Connecteam calls, then the refresh of one group.
6. The queue, the hourly run, grouped alerts and `/health`.
7. The EH webhook route, and `npm run leave:webhook` to register it.
8. `npm run leave:preview`: a local table of each person, their balance now and the new one.
9. Runbook: setup, preview, turning on, turning off, teardown and an upgrade note.

Then `code-review`, fixes, and a pull request when you ask for one. Nothing merges before the rehearsal below passes.

## How you test it before the client gets it

**1. Automatic, on every commit.** The full test suite, including these cases:
- each line of the formula, rounding, below zero, and draft pay runs
- a failed read writes nothing
- preview never sends a write
- a leave failure in the cron doesn't stop the approval sweep
- a leave job never reaches onboarding code, or the reverse
- the webhook refuses a missing or wrong secret, and answers 404 when off

**2. On the rehearsal deployment**, with demo accounts only:

| Step | Do this | Expect |
|---|---|---|
| 1 | Deploy the branch with leave **off** | Nothing new on Cloudflare except two empty tables |
| 2 | Onboard a test person, edit them, and enter a bad BSB | Same behaviour as today |
| 3 | Create a demo policy (limited, hours, 0 accrual, no negatives), fill in the leave types file, run `npm run leave:check` | It passes, and refuses a policy in days |
| 4 | Set **preview** and deploy, then run `npm run leave:preview` | Figures match EH by hand. Connecteam is unchanged |
| 5 | Set **on** and deploy | Connecteam shows the previewed figures |
| 6 | Approve future leave in EH | The Connecteam balance drops within about a minute |
| 7 | Cancel that leave in EH | It goes back up, within the hour at the latest |
| 8 | Put leave in a **draft** pay run, then delete the draft | The balance doesn't jump either time |
| 9 | Give a test person a past end date | Set to 0 once, then left alone |
| 9a | Archive a test person in Connecteam who is still active in EH, on a policy with a limit | The others in their group still refresh. Whether Connecteam lets an archived person's balance be set wasn't known before this |
| 10 | Put a wrong EH key on the rehearsal Worker | One grouped leave alert. Onboarding alerts too, because it uses the same key. Put the key back afterwards |
| 11 | Set **off** and deploy | Balances stop changing. Onboarding carries on |

**Results, 28 December 2026 (UTC).** Every step passed on the rehearsal deployment with demo accounts, except that step 10 didn't exercise onboarding's own alert:

| Step | What happened |
|---|---|
| 1 | No new queues, no `leave` block in `/health`, and the webhook answered 404 |
| 2 | Onboarding worked as before. A bad BSB got one message, and the fix and a phone number change reached EH |
| 3 | The check refused a policy in days and passed one in hours |
| 4, 5 | Preview showed one change (0 to 40) and changed nothing. On set it to 40 |
| 6, 7 | Leave entered on EH's screens, then declined there. EH's webhook moved the balance to 32.4 and back to 40 |
| 8 | 32.4 before, during and after the draft. EH's own balance stayed at 40 throughout |
| 9 | Terminated in EH: 40 to 0, then a balance set by hand was left alone. Reactivated: back to 40. EH wants a termination reason with an end date |
| 9a | An archived person's balance can be set. All 11 people refreshed in one group with them in it. Asking for requests by ID gives a 400 for everyone if one is archived, so the sync reads requests without IDs |
| 10 | Four jobs used up their retries in about 16 minutes and raised one Leave balances alert. Refreshes worked again once the key was back. Onboarding's own alert wasn't seen, because nothing was being onboarded |
| 11 | A leave change in EH no longer reached Connecteam. A phone number change still reached EH |

It also found three bugs, now fixed: the tests failed wherever `.dev.vars` had leave on, which would have blocked `update.sh`; the Leave balances alert said onboarding wasn't affected, which is wrong for a bad key; and the deploy check didn't mention a setting being removed.

Never finalise a pay run in the test EH business: its Single Touch Payroll is on, so it could lodge with the ATO.

**3. At the client.** Update with leave off and leave it for a few days. Then preview: the client checks the figures, and one normal pay run passes the pay run check in step 0. Only then on.

## Open questions

### Answered
1. The client's EH API key can read leave and pay runs, and register webhooks (owner, 28 December 2026). `npm run leave:check` confirms the two reads before leave is turned on.
2. There is no EH business where a test pay run can safely be finalised. The only test business has Single Touch Payroll on (checked 28 December 2026). So the balance drop is checked at the client instead, in preview.

### For the client
3. Which leave types should show, and are they all in hours in EH?
4. Do employees rely on any Connecteam leave balances today? The first "on" overwrites those for mapped types.
5. Does payroll apply approved leave records to pay runs, or type leave straight in? An approved record that's never applied would lower the balance forever. The preview flags unapplied leave that ended over 60 days ago.
6. Are they happy that a negative balance shows as 0?

### Unconfirmed facts

| Fact | Settled by |
|---|---|
| Whether EH retries a failed webhook delivery | Not tested in the rehearsal. The hourly refresh covers it |
| What a `PayRunFinalised` delivery looks like | The name is accepted. The hourly refresh covers pay runs |
| Whether `asAtDate` with a future date adds expected accruals | Not needed: we leave the date out. Approved future leave wasn't deducted with or without it (tested 22 December 2026) |
| EH's balance drops when a pay run is finalised | The pay run check at the client, in preview, before switching on. If it doesn't, balances read too high after a pay run |
