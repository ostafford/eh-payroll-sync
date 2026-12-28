# Leave balances live in this repo, as an isolated module that is off by default

## Status

accepted. Reverses ADR-0014 of `ostafford/connecteam-eh-time-off-sync`, which kept leave in its own repo.

## Context

A client who runs this sync also wants each person's leave balances shown in Connecteam. EH holds them. The time off repo has the design and tested API calls, but no working balance sync.

Its ADR-0014 rejected putting leave in this repo for two reasons: a fault in leave could stop onboarding, and a client who only wants leave would carry onboarding.

What has changed since:

- The person match is already here. `employee_map` holds each linked person's EH employee ID, so leave needs no matching of its own.
- Phase 1 only copies balances. It creates no leave in EH, so a fault can show a wrong number but can't change pay.
- No client has asked for leave without onboarding.

We considered:

- **The time off repo, as planned.** A second Worker, database and set of keys in each client's account, matching the same people a second time.
- **A second Worker deployed from this repo.** Real isolation, but two deploys to keep in step, and the leave Worker would still read onboarding's database.
- **A module inside the existing Worker.** Chosen.

## Decision

Leave balances are a module, `src/leave/`, inside the existing Worker. `LEAVE_SYNC` switches it: `off` (the default, and what any unrecognised value means), `preview` (works everything out, writes nothing to Connecteam) or `on`.

The rules that keep onboarding safe:

- Onboarding code never imports the leave module. Only the Worker's shared entry points do: `src/index.ts`, `src/health.ts` and a type in `src/env.ts`. The leave module may read `employee_map`, and never writes it.
- With leave off, the built deploy config is the same as it was before leave existed. A test compares them.
- Leave has its own queue and dead-letter queue, routed to the module before any onboarding code runs.
- In the cron, leave goes last, inside its own error handling, and only adds jobs to its queue.
- Leave gives way on shared API limits. It waits at 40 Connecteam calls left in the minute, and stops a job at 25% left in the day, before onboarding pauses (20 and 200). It makes at most 2 EH calls a second of the 5 the key allows. The one exception is the Leave balances alert: one Connecteam call a day at most, sent even when few are left.

This is the only place where EH data flows back to Connecteam. The Sync itself stays one-way.

## Consequences

- **The risk we accept:** one Worker means one deploy. A fault that stops the Worker from starting stops both, and a leave change ships in the same update as onboarding. The full test suite runs before every update, and turning leave off is one setting and a deploy.
- **EH calls share one key.** Leave's pace doesn't know what onboarding is doing at that moment. If both are busy, EH may answer 429, which both already retry.
- **A client who only wants leave** still has to deploy onboarding. If one appears, the module has few enough ties to move out.
- **No hours or balances are stored or logged** (ADR-0001). The leave tables hold IDs, times and outcomes.
- **Leave requests are phase 2.** They create leave in EH and so reach pay. That needs its own decision, and may be a reason to look at this one again.
