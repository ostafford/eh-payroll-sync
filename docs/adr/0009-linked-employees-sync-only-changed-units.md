# Linked employees sync only what changed since their baseline, permanently

## Status

accepted. Amended by ADR-0021: a link can be undone.

## Context

A **Pre-existing employee** was entered and paid in EH by hand before go-live. Their Connecteam onboarding pack was filled in around the same time, but since then the client has kept EH up to date, not the pack. A normal sync sends the whole mapped profile on every edit, and EH's unstructured endpoint keeps only what it's sent. So the first sync after approval would overwrite months of hand-kept EH data with the pack's old values, and a TFN merge means it happens silently (#131, #135).

We considered three options:

- **Full sync after the link.** Simple, but it's the overwrite this whole effort exists to prevent.
- **Per-field ownership** (EH owns some fields permanently, Connecteam owns the rest). Out of scope for this effort: it's a choice about every employee, not just pre-existing ones.
- **Diff against a baseline.** Send only what the employee actually changed in Connecteam after the link. Chosen.

## Decision

Once a Pre-existing employee is linked (the link sets only the Payroll ID, or finds EH already holding it when it comes from a Connecteam field, ADR-0011), they're a **Linked employee** for good. Every later sync sends only the **units** whose Connecteam value differs from their **Baseline**. They never go back to a full-profile sync, unless the admin unlinks them (ADR-0021).

- **Units.** A unit is a single field, or a group EH needs sent whole (#135): bank account 1, residential address, emergency contact 1, super, tax declaration, the pay-run set. A change to any value in a group sends the whole group.
- **Baseline.** One fingerprint per unit, taken when the admin confirms the pair (ADR-0014), or at the link for one with no pair. Fingerprints are HMAC-SHA-256 with a Worker secret and never values (ADR-0001): an unkeyed hash of a 9-digit TFN can be brute-forced. They're stored on `employee_map` (`baseline`: unit → fingerprint plus the key id; `linked_at` marks the row as linked). Beside them, for every unit the field map can fill, those its rules build (super, tax declaration) included (#266), the Baseline lists which EH field names held a value: names only, never values. That's what tells a field blank at the link and filled in later (a change, sent) from one added to the field map later (new, not sent), and what spots a group now partly blank (#152).
- **Moving forward.** A unit's fingerprint updates only after EH accepts the write that carried it. On a Correction it keeps the old one, so the next edit sends it again. Units that weren't sent don't change.
- **Never pushing stale data by accident.** Each of these is recorded in the baseline **without being sent**:
  - a baseline made with a different key id (a rotated or lost secret), with one admin-channel line;
  - a unit the baseline doesn't know of yet (a field added to the field map later).
- **Clearing.** A unit that changed from a value to blank (or a group that's now partly blank) isn't sent, because nothing clears an EH field safely (#135). The admin gets one follow-up to clear it by hand, and the baseline moves. A group goes whole or not at all, so the follow-up also names the rest of a partly blank group: an edit to it in the same change isn't sent either. The follow-up is informational and leaves the sync's outcome as it was, so the recheck never posts "resolved" for it.
- **An incomplete bank account waits** (#258; amended 2026-12-30). Connecteam sends an edit per field saved, and without the approval gate (ADR-0002) a bank account filled in one field at a time would reach EH in parts. So bank account 1 is sent only once the account name, BSB and account number are all filled in, or those of the three the field map maps. Until then it isn't sent, isn't a Correction, isn't named in the Link notice, and its Baseline doesn't move, so the whole group goes once it's complete. Other changed units in the same edit still go. Clearing a field that held a value in the Baseline is still a clearing, as above.
- **A part-filled address waits too** (amended 2026-12-30). The residential address is held the same way until the street, suburb, state and postcode the field map maps are all filled in. EH merges a partial address and works out the rest from the suburb, without an error: on the demo business, "Richmond" alone became Mount Richmond 3305, and "Geelong" became East Geelong 3219. With the state or postcode it got both right. The country isn't waited for, and an overseas address (state INTERNATIONAL) isn't held, since the admin is told to enter it by hand. The cost: someone who never fills in one of those fields has no address change sent. The admin is told once it has waited a day (ADR-0021). Other groups aren't held: an emergency contact is merged field by field, with nothing guessed.
- **An address EH blanks is put back** (amended 2026-12-30). Given a suburb EH doesn't recognise, EH answers 200 but blanks the suburb, state, postcode and country it held, even when the address sent is complete. So the address EH holds is read before the write and, if EH blanked it, written back straight away and read again, as a 200 doesn't say it took. The employee gets a Correction about their address, whatever reason EH gives for the record being Incomplete, and the Baseline doesn't move. If EH can't be read after the write, the old address goes back too and the job retries.
  - The old address is only ever in the job's memory (ADR-0001). So if the job dies before it's back, or EH won't take it back, it's gone: the admin is told, without the address, to check it and enter it by hand (ADR-0007, rows 6k and 6l).
  - Until the employee fixes the suburb, each later edit sends the address again, and it's put back again.
  - A new hire's syncs, first and later, aren't covered.

  Considered: storing the old address, even encrypted, until it's back (it closes the gap, but keeps personal data in D1), and checking the suburb first (EH's API has no lookup open to this key).
- **Before the field names were kept.** A Baseline without them knows only the units it has a fingerprint for, so a field blank at its link and filled in later is taken as new and not sent. No such Baseline was live when the names were added (#152).
- **Before rule-built units were listed** (#266; amended 2026-12-29). Until then a Baseline left out a super unit that was blank, so super filled in later read as new and was never sent, and nobody was told. A Baseline now also records that its rule-built units are listed (`rulesKnown`). An older one with no super entry can't say whether super was blank or not in the field map yet, so the next sync settles it:
  - super still blank in Connecteam: recorded as blank, so filling it in later is sent;
  - super filled in, and EH holds **no** super fund: sent, as there's nothing to overwrite. This is read from EH's per-person fund list, since the bulk list can leave a fund out (ADR-0014). Nothing is stored about it until EH accepts the write. So after a Correction or a failed write the next job asks EH again, as payroll may have entered a fund since;
  - super filled in, and EH already holds **that** fund (the same USI and member number): baselined without being sent, and nobody is told. That's what a retry finds when EH took the write but its response was lost (ADR-0007);
  - super filled in, and EH holds only **other** funds: baselined without being sent, with one informational admin-channel notice to compare them by hand;
  - the fund list can't be read: the job retries, no super is written and the Baseline doesn't move.

  Considered: never sending and always telling the admin (every case becomes a hand fix), and a one-off script over the live database (misses anyone who fills super in before it runs). The accepted cost is that if the super rule really was added after an older Baseline, someone with no fund in EH has their super sent. The tax declaration needs none of this: a blank answer is a mapping issue, which already put it in the Baseline.
- **Self-managed super funds** (amended 2026-12-29). The sync never sends one, so it isn't a unit, and a Linked employee adding one used to go unnoticed. The Baseline keeps the ABN's keyed fingerprint beside the units (`smsfFingerprint`, null for none). A new or changed one posts one informational Manual-follow-up notice, never the ABN, and then the Baseline moves. A Baseline from before this that held a fund with a USI shows they switched, so the admin is told. Otherwise it can't say whether the fund is new, so EH decides: with no super fund there the admin is told, otherwise it's recorded without a notice, as payroll may have set it up already. The cost is that someone with such a Baseline who added one while EH held another fund isn't announced; `npm run super-check` lists them. One already there when the Baseline is taken isn't announced either.
- **Scope of checks.** Mapping issues count only inside changed units. Read-back compares only the units that were sent. Constants are never sent. The pay-run set is sent only when the Connecteam pay rate changes, worked out against EH's current record as #102 does.
- **Order.** `last_payload_hash` still skips identical bursts first. If the hash differs but no unit does, the sync ends as skipped ("no change since the link") and stores the new hash.

## Consequences

- EH is the source of truth for a Linked employee, apart from what they change in Connecteam afterwards. A wrong value in EH stays wrong until someone edits that field in Connecteam or fixes it in EH.
- Losing the baseline secret doesn't overwrite anyone, but every Linked employee is re-baselined against their current pack. Edits made in Connecteam since their last accepted sync, and not yet pushed, are absorbed into the new baseline and not sent.
- Super absorbed before #266 can't be told from super that was sent, as neither the Baseline nor `sync_log` says. `npm run super-check` compares Connecteam with EH instead, read-only, and lists ids only (ADR-0001): Linked employees with no fund in EH, and those whose EH fund differs, which may just be EH kept up to date by hand. A self-managed fund can't be compared, so it's always listed.
- Undoing a link is ADR-0021's unlink.
- **No approval is needed to link, or to sync a Linked employee's edits** (#258; amended 2026-12-30). The admin's confirmation is the go-ahead. When each pair may link is ADR-0018's trial and release.
