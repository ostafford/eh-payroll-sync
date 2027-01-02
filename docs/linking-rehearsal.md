# Linking rehearsal checklist

The gate before any client links: no client runs `./scripts/setup-wizard.sh --stage link`
until every scenario below passes on the **Rehearsal deployment** (ADR-0006).
Decided in [#145](https://github.com/ostafford/eh-payroll-sync/issues/145); a
client whose Payroll IDs come from a Connecteam field (ADR-0011) is gated on
the Payroll ID path alone (part B).

Tick it off on every run. It rehearses the live-rollout path in the RUNBOOK
("Rolling out linking on a live deployment"), so follow that section's
commands exactly: a step that doesn't work as written is a RUNBOOK bug too.

**A failure** is fixed on a short-lived branch and merged by PR. Then re-run
the failed scenario and everything after it. Re-run the rollout steps only if
the fix touched them. File an issue for anything found, even once fixed.

**Proving "only the Payroll ID changed"** is the EH before/after diff:
`npm run eh-diff -- snapshot <EH id>...` before, `npm run eh-diff -- diff`
after. It prints field names only, never values, and exits `2` when anything
beyond `externalId` changed.

## Before you start

- [ ] The rehearsal deployment is on the last commit before linking
      (`d3082b9`, 2026-11-05), so the update in scenario 1 is the real one.
      Or, on the demo deployment (`self`, below), it's on its last deployed
      build and isn't updated before scenario 1.
- [ ] Every fixture below exists, and no pack is approved except F7's. At least 6
      of them can be confirmed (F1–F1d, F2 and F7), so there is a trial.
- [ ] Nobody else is using the rehearsal accounts during the run.

### Running it on the demo deployment instead

The demo deployment (`self`, on the demo Connecteam and EH accounts) can stand
in for the Rehearsal deployment. It isn't a client, and a second Worker on the
same Cloudflare account would collide with it: the Worker, database and queue
names are fixed in `wrangler.jsonc`. What changes:

- **Starting point.** `self` already has the linking migrations and a
  `BASELINE_KEY`, so it can't go back to `d3082b9`. Scenario 1 updates it from
  its last deployed build to `main`. That's still a real `update.sh` run on a
  live deployment, just not from before linking.
- **Scenario 1's key check.** `update.sh` finds `BASELINE_KEY` already set and
  doesn't put a new one. Scenario 11 still covers a new key.
- **Part B.** Set `identity.externalIdFrom` in `self`'s own
  `clients/self/field-map.json`. Employees who already synced keep their stored
  key (ADR-0011), so nobody is re-keyed. Put it back afterwards if `self`
  shouldn't keep it.
- **Run log.** Note "demo deployment" and the build it started from.

## Fixtures

Invented people only, with checksum-valid fake TFNs: the Pre-create check
skips ATO placeholder TFNs. Enter the EH side by hand in EH's UI. Note each
fixture's Connecteam user id and EH employee id on your own copy, not here.

| # | Fixture | EH side | Connecteam side |
|---|---|---|---|
| F1 (+F1b–d) | Linkable | full record; address and phone deliberately different from the pack | completed pack, same email and names |
| F2 | Ambiguous | two plausible records (same names, one shares the email) | completed pack |
| F3 | Near-miss | record with a matching TFN but a different email | pack, not on the Link list |
| F4 | Terminated rehire | terminated record, same name + date of birth | pack, not on the Link list |
| F5 | Plain new hire | none | pack |
| F5b | Changed surname | record with the same first name and mobile, another surname and email | pack |
| F6 | EH-only | record | none |
| F7 | Approved but never synced | record | approved before the update, while the queue is paused |
| F8 | Can't link: already linked to someone else | record carrying another Connecteam user's Payroll ID | pack with a matching email |

## Part A: the Link list path

Each scenario's expected result is what passes. Anything else fails it.

1. **Rollout.** Pause the queue, approve F7, then follow the RUNBOOK's rollout
   steps: `./scripts/update.sh` → `./scripts/setup-wizard.sh --stage link`.
   Confirm every pair in one save, answer **no** to starting the trial, then
   resume the queue.
   - [ ] `update.sh` says it put `BASELINE_KEY` (a new one, kept in `.dev.vars`;
         on the demo deployment it's already set) and ends with `✓ update complete`.
   - [ ] F1 (and F1b–d) are suggested; F2 needs a choice; F6 isn't listed;
         F8 shows "Can't link: already linked to someone else".
   - [ ] F5 shows "not found in EH: new hire?" and F5b suggests their record
         as "similar first name, same mobile" (#311). Answer both: F5 a new
         hire, F5b linked. Stop with Ctrl-C, run it again: both answers are
         still there.
   - [ ] "Save these links?" names F5 as created new. Leave F2 undecided: it's
         counted as "held on approval, not created" (#264).
   - [ ] Five minutes after resuming, nobody is linked, F7 included though
         approved: neither the update nor the save links anyone.
2. **Trial, then release** (ADR-0018). Snapshot the 5 people the link stage
   names, run it again and start the trial. Once they've linked,
   `npm run eh-diff -- diff`.
   - [ ] Only those 5 link, though their packs aren't approved, and the rest wait.
   - [ ] The diff exits `0`: `externalId set` and nothing else for each.
   - [ ] The first 3 get a Link notice each; the rest are counted in one
         Bulk summary about 3 minutes later (ADR-0013). No employee DMs.
   - [ ] The alerts channel gets one "linking trial has finished" message.
   - [ ] `GET /status` shows each `ready` with `linked: true`.
   - [ ] Approve someone who's waiting: nothing is created in EH, and no message.
   - [ ] Re-run the link stage and release: the rest link within a few minutes,
         with no profile edit.
3. **Changed units.** Snapshot F1 again. F1 edits their phone and bank account.
   - [ ] The diff names only the phone and bank fields; F1's differing EH
         address is untouched.
4. **No-op.** F1 re-saves their profile without changing anything.
   - [ ] Nothing is written (diff shows no new change) and no message is sent.
5. **Cleared field.** F1 blanks a synced field.
   - [ ] Nothing is sent to EH, and one admin notice names the cleared field.
   - [ ] F1's next unrelated edit doesn't repeat that notice.
6. **Held, then linked.** Snapshot F3's EH record. Approve F3.
   - [ ] F3 is held: one Existing-match notice, `ops.held` goes up by 1, and
         `GET /status` shows `waiting_on_admin` "held on approval…".
   - [ ] In `--stage link`, F3 is under To review; link them and save.
   - [ ] Within a few minutes of saving they're linked, with no second trial,
         and the diff shows only `externalId` changed.
   - [ ] Approve F2, left undecided in step 1: held too, with a notice saying
         so, and nothing created in EH. Re-run the link stage: F2 is still under
         To review. Link them and save: linked within a few minutes (#264).
7. **"New hire, not this person".** Snapshot F4's terminated EH record. Approve F4.
   - [ ] F4 is held, and the notice says "Terminated in EH".
   - [ ] In `--stage link`, mark F4 "New hire, not this person" and save.
   - [ ] After F4's next profile edit (or the daily recheck), a new EH employee
         is created, and the diff of the terminated record shows no changes.
8. **Plain new hire.** Approve F5.
   - [ ] A full create (`matchType=None`) and the normal Success message and
         Admin success notice.
9. **Approve everyone.** Approve every remaining fixture pack.
   - [ ] Approving a Linked employee with nothing changed writes nothing to EH
         and sends no message.
   - [ ] `/health`: `ops.pendingLinks` and `ops.held` are `0`, `ops.queueBacklog`
         drains to `0`, `ops.linked` matches the links made.
10. **Undo a link.** Follow the RUNBOOK's "Unlinking someone" on F1b.
    - [ ] An edit to F1b before they're linked again changes nothing in EH and
          sends no message.
    - [ ] Re-running the link stage relinks F1b, and no full sync runs
          (snapshot first; the diff shows only `externalId`).
11. **Lost baseline key.** Put a new `BASELINE_KEY` (RUNBOOK "Rotating keys").
    - [ ] F1's next edit re-baselines them with nothing sent, and the alerts
          channel gets one line about the key, once for everyone.
    - [ ] F1's edit after that pushes only the unit they changed.

## Part B: the Payroll ID field path (ADR-0011)

Run with `identity.externalIdFrom: { "customFieldId": <id> }` set in
`clients/self/field-map.json`, the field being a Connecteam **text** field
holding each fixture's EH External ID. Follow the RUNBOOK rollout's "Payroll IDs
from a Connecteam field" steps. Scenario 6 is the exception: it checks that the
field check refuses a field holding EH Employee IDs, before anything is set.

1. **Copied ID matches and a key agrees.**
   - [ ] Linked, with no EH write: the diff exits `0` with no changes at all.
2. **Copied ID has a typo** (the person is in EH by TFN or email).
   - [ ] Held, and the notice says "Their Payroll ID in Connecteam isn't in EH; check it for a typo."
3. **Same ID on two Connecteam users.**
   - [ ] `npm run preflight` flags it, and the second one can't link.
4. **Blank ID for someone in EH whose record has a Payroll ID.**
   - [ ] Held, and the notice says "Copy their EH Payroll ID into **‹field›** in Connecteam."
5. **ID edited in Connecteam after the link.**
   - [ ] One admin alert; the stored key keeps working and nobody is re-keyed.
6. **The wrong way round: a copied field holding EH Employee IDs** (#219, #228).
   Fill a second Connecteam text field with each fixture's EH **Employee ID**
   (EH's own record number, beside the External ID in General settings), not
   its External ID. Run `npm run field-check`, change the **EH External ID**
   row, answer `y` to "Does another system … already set the EH External ID",
   and pick that field.
   - [ ] The check prints counts only, mostly "an EH Employee ID", and doesn't
         take the field: "holds EH Employee IDs, not EH External IDs".
   - [ ] Answering `y` to "Use it only to suggest links in the link stage?"
         saves `{ "skip": true, "hint": <id> }` in `field-picks.json`, and the
         row reads `default; hint "<field>"`.
   - [ ] After the Field map stage, `field-map.json` has
         `identity.ehEmployeeIdHint` for that field, and `externalIdFrom` is
         unchanged.
   - [ ] In `--stage link`, a fixture whose EH External ID isn't their
         Connecteam User ID gets that EH employee as a suggestion, just below
         an email match.
   - [ ] Put `field-picks.json` and `field-map.json` back afterwards if `self`
         shouldn't keep the hint, and run `npm run save-settings` if they
         were saved in between.

## Cleanup

- [ ] Keep the deployment and the new `BASELINE_KEY` (back up `.dev.vars`).
- [ ] Delete every fixture in EH (including F4's new record and F2's spare) and in Connecteam.
- [ ] Delete their `employee_map`, `pending_link`, `unlinked_user`, `unlinked_from`, `not_included`, `link_answer` and `sync_log` rows in D1
      (`npx wrangler d1 execute eh-payroll-sync --remote --config wrangler.deploy.json --command "DELETE FROM … WHERE ct_user_id IN (…)"`).
- [ ] Delete `eh-snapshot.json`: it holds the fixtures' full EH records.
- [ ] Log the run below.

## Run log

Date, path, pass/fail per scenario, issues filed. No names, ids or values.

| Date | Path | Result | Issues filed |
|---|---|---|---|
| | | | |
