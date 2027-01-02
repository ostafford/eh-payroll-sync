# Client setup walkthrough

What a client's setup call looks like with `scripts/setup-wizard.sh`, stage by
stage: what the client does, what they should see, and how long it takes.
Written from the rehearsals (ADR-0006, #73). `docs/RUNBOOK.md` has the
reference detail behind each stage.

## Before the call

The client needs, ready to sign in to:

- **A Cloudflare account on the Workers Paid plan** (~$5/month). The sync uses
  Queues, which the free plan doesn't include.
- **Connecteam admin access**, to create an API key with **read** on users and
  onboarding, **write** on chat, and **write on custom fields** (the wizard
  creates fields and the award dropdown).
- **Employment Hero Payroll admin access**, to create an API key.
- **Their award installed in Employment Hero**, if they pay under one. Choosing
  an award is a payroll and legal decision, so the wizard doesn't do it.
- **An onboarding pack** in Connecteam that new employees complete.

The integrator needs the repo cloned and `npm` working.

> **EH External ID vs EH Employee ID**
>
> Employment Hero shows two IDs side by side on an employee's General
> settings, and they're easy to mix up:
>
> - **External ID**: the ID the sync looks each person up by (its
>   Payroll ID). By default it's their **Connecteam User ID**, which the sync
>   writes into EH itself, so nothing needs copying into Connecteam.
> - **Employee ID**: EH's own number for the record, also in its URL. The
>   sync never matches on it or writes it.
>
> Only pick a Connecteam field for the EH External ID (stage 8) if another
> system, such as an old payroll or an HR system, already set the External
> IDs in EH and the client copied them into Connecteam. The field check
> compares the field with EH's data first: one that holds EH Employee IDs
> isn't taken, but can be kept only to suggest links in the link stage (the
> EH Employee ID hint).

**If the client's staff are already in Employment Hero,** the wizard shows
what syncing each person will do at the end of the Field map stage (stage 9).
It's read-only and covers everyone in the onboarding pack, approved or not. Each
person is one of:

- **Found: will be linked.** Their EH External ID finds one EH employee and their
  email, TFN or name + date of birth also agrees. Approval links them with no
  EH write.
- **Found, but nothing else agrees: will be held.** Usually a typo in the
  copied EH External ID field. Fix it in Connecteam.
- **Not found: will be created,** or **will be held** if someone in EH has the
  same email, TFN or name + date of birth (the Pre-create check). Someone whose
  pack answers don't map yet is marked `details incomplete`: the sync asks them
  to finish first, then goes ahead. The same mark shows on anyone the sync would
  update (not a Linked employee, who gets only their changes).
- **Payroll ID used twice.** Two Connecteam people share one EH External ID, EH holds it on
  two records, or the EH record it finds already belongs to someone else the
  sync has synced (approval would write over that person's record, then post
  an alert). Fix it before either is approved.
- **Link will be blocked.** The sync will try a link (from the Link list, or by a
  copied EH External ID that agrees), but the link step would refuse it,
  write nothing, and post a Can't-link alert. The reason is shown: the EH
  record is already someone else's, their External ID is on a different EH
  record, the EH employee no longer exists, or it has a different EH External
  ID. To fix: re-run the link stage, and replace the EH External ID or pick a
  different EH employee. The wizard says how many, and carrying on needs a
  typed `yes`, not just Enter; it doesn't stop the setup.
- **No Payroll ID:** the client's EH External ID field is set but blank for them,
  so they get their Connecteam User ID. Always listed; it needs a look only when
  they'd also be held.
- **On the Link list: links, no EH write.** The EH employee confirmed in the
  link stage already holds their EH External ID, so the sync only links them,
  once their turn comes after you start linking there. Approval isn't needed.
  This is the expected case when EH's External IDs already are the Connecteam
  User IDs.
- **On the Link list: links, writes External ID.** The same, and the link
  writes their EH External ID: EH had none, or the admin chose to replace
  it (marked `replaces EH's External ID`). A Link list row saying "New hire,
  not this person" shows under "Not found: will be created" instead.
- **In EH under this Payroll ID, but never synced.** EH holds their EH External ID
  but the sync has no record of them (for example, after a reset). Approval
  writes their Connecteam details over that EH record, so check it's the same
  person.
- **Already synced or linked:** the sync already has their EH record.
- **Left out of the sync:** the field map's exclude rule leaves them out.

A terminated EH employee is marked `terminated`. On a live deployment the check
also reads the sync's database (who has synced or is linked, their stored
EH External ID, and the Link list). At stage 9 of a first setup there's no database
yet, and it says so; once `.dev.vars` names one, a failed read stops the check.

It prints Connecteam and EH ids and the names of the keys that agree, never a
name or detail. It doesn't block: the wizard asks before carrying on (a typed
`yes` when a link will be blocked).
`--stage link` on a live deployment runs it again first, when the database and
the Link list exist. Re-run it
any time, before linking or approving anyone, with:

```sh
npm run preflight
```

**Allow about 30 minutes:** ~10 for stages 1–10, a few for deploy and
webhook, longer for linking a large headcount, and up to 15 for Cloudflare to start the first approval check
(the wizard can wait for it).

## Stage by stage

| # | Stage | The client… | They should see | Time |
|---|---|---|---|---|
| 1 | Cloudflare account | Signs in when a browser tab opens. A brand-new account has no workers.dev subdomain: the wizard asks for one (lowercase letters, digits, hyphens; unused across Cloudflare) and retries a name that's taken | Their own account name. **Check it**: the deploy goes to whatever account this shows. Then "The account's workers.dev subdomain is …" or "Registered ….workers.dev" | 1–3 min |
| 2 | Connecteam: API key | Creates a key, pastes it (hidden) | — | 1–2 min |
| 3 | Connecteam: custom publisher | Creates the "Employment Hero Sync (Automated)" publisher, pastes its ID | — | 1–2 min |
| 4 | Connecteam: alerts channel | Creates "EH Sync Alerts", picks it from the list | — | 1–2 min |
| 5 | Connecteam: onboarding pack | Picks the pack from the list | A webhook secret is created (or kept, on a re-run) | 1 min |
| 6 | Employment Hero: API key | Creates a key, pastes it (hidden) | — | 1–2 min |
| 7 | Award classifications | Says whether they pay under an award; confirms it's installed in EH | The classifications imported into the "EH Pay Rate Template" dropdown (or "Nothing to do" on a re-run) | 1 min |
| 8 | Connecteam field check | Confirms the matched fields (one "y"), picks any it asks about; reads the table; creates missing fields if offered; **attaches new fields to the onboarding pack** by hand. The **EH External ID** row starts as "(Connecteam User ID) default"; change it only if another system already set EH's External IDs (see the box above) | `29 ok · 0 required to fix · 0 to check` when everything is in place | 1–5 min |
| 9 | Field map | Nothing, unless their fields changed since a previous run; then reads the check before go-live and confirms to carry on | A new client: "Built your field map from your Connecteam fields". A re-run: "Nothing to change", or the differences to copy across. If the settings on this computer aren't the ones a live sync uses, stage 8 or 9 first lists what differs and asks. Then each pack person's outcome, problems first | 1–5 min |
| 10 | Pay-run settings | Picks pay schedule, location and primary pay category from their EH lists, then the pay rate source | "Saved to …", then the tests pass | 1–2 min |
| 11 | Provision Cloudflare resources | Confirms (the only question in this stage) | ✓ Database created · ✓ Database set up (4 steps) · ✓ Queues ready | 1 min |
| 12 | Link Pre-existing employees | Works down the list with you (Enter links, or says someone with no match is a new hire; `/` searches EH; `x` don't link), then `c`, `y` to save. Anyone left unanswered is held on approval, and each answer is kept if you stop partway. Nothing is live yet: the sync's first run syncs every pack already approved, so this comes first (ADR-0012). An empty list asks you to confirm nobody is already in EH, which makes everyone with no match a new hire; quitting stops the wizard before the deploy. After saving, it names up to 5 people and asks whether to start with them as a trial: they link once the sync is live, approved or not. Say no to do it later. Re-run it alone later, which is also how to start the trial or release the rest, with `./scripts/setup-wizard.sh --stage link` | "Saved: N links added or changed", or "No changes to the Link list" | 2–15 min, by headcount |
| 13 | Push secrets + deploy | Waits | ✓ Stored … (×4) · ✓ Saved the field map and other settings in the sync's database · ✓ Deployed: the Worker's address · ✓ Health check passed | 1–2 min |
| 14 | Register the webhook | Edits a test profile when asked | The webhook listed as `enabled`, then "the Worker accepted a profile update" | 2 min |
| — | First approval check | Optionally waits | "✓ the first approval check ran" (up to 15 min on a first deploy) | 0–15 min |

**A copy of the run** is saved as `setup-wizard-<date>-<time>.log` in the repo
folder (git-ignored), as plain text with every API key and secret replaced by
`[redacted]`. Cloudflare's own output from stages 11–12 is kept beside it in
`setup-wizard-<date>-<time>-wrangler.log`. The screen clears at each stage, so if anything looked wrong,
ask the client to send you that file.

**After the wizard**, together: approve a test employee's onboarding pack and
watch them appear in Employment Hero. Once the first approval check has run,
that takes about a minute.

## Known rough edges

None left from the rehearsals (#73). If the client hits something new, the
session log (below) is the first thing to ask for.

**Re-running the wizard on a live deployment** is safe for the webhook since
#82. It keeps the existing secret and updates the existing webhook instead of
adding one. A run from a **fresh clone** (no `.dev.vars`) still generates a new
secret, so profile edits get a `401` for the few minutes between its deploy and
its webhook stage.

## Rehearsal record

### 2026-10-02: first rehearsal (ADR-0006)

Empty Cloudflare account → working Sync, webhook and Correction path, in the
one set of demo accounts. It rebuilt the `self` deployment in place, from a
separate `EH_Webhook-rehearsal` folder (the project's name until ADR-0008). Its findings became #55, #57, #60–#70.

### 2026-10-03: re-run, stages 1–10

There is one set of accounts (Connecteam, EH business `555455`, Cloudflare),
and they run the live Sync. So the re-run used a fresh clone, walked stages
1–10 with the existing API keys, and **stopped at stage 11** (answered No) so
the live Sync wasn't touched. Plan: #73.

| Stage | Result |
|---|---|
| 1–6 | All values collected correctly and matching the live deployment, except a **newly generated webhook secret** (evidence for #82) |
| 7 | `140 options; 0 missing. Nothing to do` |
| 8 | `28 ok · 0 required missing or wrong · 0 warnings`; nothing to create |
| 9 | Kept the map: `= 28 fields identical`, award kept |
| 10 | Weekly / Connecteam / Permanent Ordinary Hours + award: the saved map is **identical** to the tuned map, no JSON edited; 429 tests pass |
| 11 | Stopped (No). Afterwards: Connecteam fields, webhooks, Cloudflare D1 and the live Worker all unchanged |

- **Time:** about 10 minutes for stages 1–10.
- **Browser links:** all worked.
- **Feedback:** the text felt cramped and "too terminal-like". It needs more
  spacing and more explanation of how each question connects to the other
  steps (#64). The screen clears per stage and nothing is logged, so stages
  1–8 couldn't be reviewed afterwards (#83).

**Not covered by this re-run** (proven elsewhere):
- deploy, webhook and the first-check wait (first rehearsal, #68, #69)
- the "replace a map from another account" path (#76)
- creating fields on a fresh account (#78's live create test)
