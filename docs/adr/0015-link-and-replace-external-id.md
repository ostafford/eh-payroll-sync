# Link and replace External ID, and the EH Employee ID hint

## Status

accepted. Amends ADR-0011 (linking by a Payroll ID).

## Context

ADR-0011 assumed a client who copied a Payroll ID into Connecteam had copied EH's **External ID**. It is easy to copy EH's **Employee ID** instead, EH's own record number, which EH shows right next to it (#214, #217). If the EH records' External IDs hold the CT User ID, every confirmed link then meets an External ID that differs from the Payroll ID the sync uses, and is blocked. Until now, the only fix was changing EH by hand.

Two needs came out of it:

- a way for the admin to say "this EH record is theirs: overwrite its External ID" without editing EH by hand;
- a use for the Employee ID the client did copy, without ever matching on it again.

## Decision

**Link and replace External ID (#217 decision 3).** When a confirmed pair's EH record holds a different External ID, the link stage's Edit pop-up names both values. It offers **Keep EH's External ID** (the link is blocked, as before) or **Replace it with the Connecteam User ID**, confirmed in a prompt that names both. The choice is stored with the pending link as the External ID the admin saw (`pending_link.external_id_to_replace`). At the link the External ID is replaced only if all three hold:

1. the admin chose Replace;
2. EH's External ID still equals the value they saw;
3. at least one Pre-create check key agrees with the EH record: email, TFN, or name + date of birth (ADR-0010, ADR-0011).

If any of these fails, the link is blocked with a Can't-link alert that says why: the External ID changed since confirmation, or no check agrees. Nothing is written. The default rule is otherwise unchanged: blank → write the Payroll ID; equal → link with no write; different and not chosen → block.

**Can't replace.** When no check agrees, the pop-up offers no replace. It lists each check that fails, by name only ("different in Connecteam and EH", "not in both to compare"), and says how to fix it: make a check agree, or set EH's External ID by hand. It then offers **Leave the link blocked** (the default), **Don't link this person**, or **Pick a different EH employee** (the row's search).

**The Link notice** says the External ID was replaced "with their Connecteam User ID (n)". It never includes the old value: admin messages carry ids, never values, as the can't-link alert already does.

**EH Employee ID hint (#219 decisions 6–8).** An optional field-map setting, `identity.ehEmployeeIdHint`, names a Connecteam field holding each person's EH Employee ID. Only the link stage reads it:

- when it names an EH employee no email matched, that employee becomes a suggestion ranked just below an email match, for the admin to confirm. For a Held employee, it comes after the EH employees the Pre-create check found;
- when it names the EH employee already matched (by email, by Payroll ID, or saved on the Link list), the row shows "✓ EH Employee ID agrees".

It never becomes the Payroll ID, isn't a Pre-create check key (so it can't be the check that allows a replace), can't hold a new hire, and the sync never reads it.

**Preflight** predicts each case the same way (`linkBlockOf`, pinned by the parity test): a replace that will go through is "on the Link list", and a refused one is "Link will be blocked" with its reason.

### Side effects, and why each is safe to re-run (ADR-0007)

1. **The External ID write.** EH is checked first by the Payroll ID. A retry after the write finds the Payroll ID already on the target, so it skips the write and doesn't compare or replace again.
2. **The "replaced" marker** (`link_replaced:<ct user>:<EH employee>`), with the existing "Payroll ID written" marker, is written **before** the EH write. EH may apply the write and the response still be lost (a timeout): the retry then finds the Payroll ID already there and skips the write, and the marker is what lets its Link notice still say the ID was replaced. A rejection from EH (nothing written) clears both markers, so a later link (say, after a fix by hand) doesn't claim a write the sync never made. Writing either marker twice sets the same value.
3. **The Link notice and Can't-link alert.** Both are claimed before they're sent, as before (ADR-0014), so a retry skips them.
4. **`completeLink`.** Unchanged: one D1 batch.

## Consequences

- A client with the wrong ID copied can be unstuck from the link stage, one confirmed choice per person, with no hand edits in EH.
- A replace can't land on the wrong person: it needs the admin's choice, the same External ID they saw, and an agreeing identity check.
- If EH's External ID changes between confirmation and the link, the link is blocked until the link stage is re-run. On that re-run, the saved Replace no longer applies.
- `pending_link` gains a column (migration 0010). `update.sh` applies migrations before it deploys, and the link stage needs the column, so a deployment updates before its link stage is re-run.
- The hint is read only on the integrator's machine. A wrong hint costs a wrong suggestion the admin can turn down, nothing more.
- The link, and so the replace, no longer waits for approval (#258, ADR-0018; amended 2026-12-30). The three conditions above are unchanged.
