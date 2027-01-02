# Every create runs our Pre-create check and turns off EH's merge

## Status

accepted

## Context

EH's unstructured create silently **merges** into an existing employee when the TFN matches, or when name + date of birth + email all match. It overwrites that record with what we send and says nothing (#131, #135). A client who entered people in EH by hand before go-live would lose those records the moment the person is approved in Connecteam. Our collision guard only notices *after* the write, and only when the merged record was already linked to someone else.

We considered three options:

- **Trust EH's merge.** It's silent and can't be undone, and the client would never know.
- **Our own check, with EH's merge left on.** A miss (a typo in one key, or an employee the filter doesn't return) still overwrites silently.
- **Our own check, with EH's merge turned off** (`?matchType=None`). Chosen. A miss becomes a visible duplicate, which an admin can clean up.

## Decision

Before every create, for every client, with no config switch, the sync runs the **Pre-create check**: up to three filtered `GET /employee/unstructured` calls, one after another. Any one of these is a hit:

- **email** matches (case-insensitive);
- **TFN** matches (ATO placeholder TFNs are skipped);
- **first name + surname + date of birth** all match. A name alone isn't a hit.

These are EH's own merge keys, made looser on purpose so a hand-entered record with one typo is still caught. Terminated employees count as a hit, flagged as terminated.

- **On a hit:** nothing is written. The person becomes a **Held employee** (`existing_match` on `employee_map`, no EH id; a `sync_log` row). The admin gets one claimed **Existing-match notice** listing every candidate and which keys matched or disagreed, never the values. The employee gets nothing.
- **When clear:** the create goes out with `matchType=None`, so EH can never merge. The after-write collision guard stays as a backstop.
- **Left undecided in the link stage (#264; amended 2027-01-02).** Someone the link stage flagged as maybe already in EH, and saved with no decision, is held at the same point even when the check finds nobody: the admin was asked and hasn't answered, and the three keys miss a record that shares only a name. They become a Held employee like any other, with a notice that says they were left undecided. Linking them or marking them "New hire, not this person" settles it. "Don't link this person" is a decision too: they go back to the check alone, and the next run remembers it. A Payroll ID copied into Connecteam that finds their EH record, with another detail agreeing, still links them (ADR-0011): nothing is created, so the hold isn't reached. Once the sync itself has put or found them in EH, the mark no longer counts.
- **Resolving a hit:** the admin re-runs the wizard's link stage. They either link the Held employee to a candidate, or confirm "New hire, not this person" (a link-list row with no EH id, which lets the create go ahead). For a client whose Payroll IDs come from a Connecteam field, they can instead fill in the person's EH Payroll ID there (ADR-0011). The daily recheck enqueues every Held employee (at most 20 a day, least recently updated first), and a profile edit does it immediately. A hold that's still unchanged re-posts its Existing-match notice at most weekly, in step with the status digest. A Held employee the admin has linked to an EH employee is queued by the minute sweep instead, once per link stage save, when their turn comes (ADR-0018; amended 2026-12-30). The daily recheck leaves out one whose turn hasn't come, so waiting pairs don't use up its 20 a day. Every job that ends moves its person to the back of that order, and someone known to be archived in Connecteam is left out until Connecteam lists them as active again, which the recheck asks once a day while anyone is (#263; amended 2027-01-02).

### Where "left undecided" is stored

In a table of its own, `unlinked_user` (migration 0014): Connecteam id, `undecided` or `dont_link`, and time. The sync reads only `undecided`. `dont_link` is there so that the next save, which shows the person again, doesn't take them as undecided. A `pending_link` row with no EH id already means "New hire, not this person", and during an update the old Worker runs on the new database: it would have created them.

## Consequences

- Nobody is marked undecided until the link stage is next saved, so an update alone holds nobody new.
- Someone already in EH can still be created when their record shares nothing the link stage or the check can match. Before it saves, the link stage names everyone who will be created, and those marked "don't link", who will be too unless the check finds them, so the admin can spot them.
- Each new hire costs up to three extra EH reads. Linked and already-synced employees cost nothing extra.
- If the check misses someone, we get a duplicate EH employee instead of a lost record. Duplicates are visible in EH and someone can clean them up.
- EH's filters return terminated employees (tested in #141), so a rehire is caught by the same three calls. The notice reads "terminated in EH" from the returned row's `status`. Name + DOB works as a single EH filter.
