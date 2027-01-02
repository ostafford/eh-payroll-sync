# Confirmed pairs link without approval, in a trial and then a release

## Status

accepted. Amends ADR-0002 (what an approval gates), ADR-0009 and ADR-0014 (when the link is made), ADR-0010 (how a Held employee's confirmed link is picked up) and ADR-0015 (when an External ID is replaced).

## Context

A **confirmed pair** on the Link list waited for that person's onboarding pack to be approved (#258). For a **Pre-existing employee** that approval decides nothing: the admin has already said who they are and which details to keep, and they're already paid from EH. It only held the link back, and their later edits with it.

Approval did do one useful job by accident. The admin could hold it back, so a go-live could link 3–5 people first and check their EH records before the rest. Without approval in the way, saving the Link list would link everyone at once, and so would updating a live deployment that has pairs waiting.

We considered three options:

- **Link everyone on the next sweep after the save.** Simple, but a wrong setting reaches everyone before anyone can look, and an update alone would start it.
- **Two saves**: confirm a few people, check them, then confirm the rest. The admin goes through the list twice, and nothing stops them confirming everyone the first time.
- **One save, then a built-in trial and a release.** Chosen.

## Decision

- **Three states, for the whole deployment.** Which confirmed pairs may link:

  | State | May link |
  |---|---|
  | Not started | none |
  | Trial | only the trial pairs, up to 5 |
  | Released | all, pairs confirmed in later saves included |

  The state is two times in `sync_meta` (started, released) and the trial's people in `link_trial`. No stored time means not started, so **an update never links anyone by itself**.
- **Only the admin moves it on**, in the link stage, after a save. It names the trial people and asks before starting. Later it shows how many linked or couldn't, and asks before releasing. A no changes nothing. With 5 pairs or fewer waiting, starting goes straight to released.
- **The stage picks the trial people**: the first on the list the sync would try. It leaves out anyone archived or left out by the field map, and takes a pair it expects to be blocked only when there aren't enough others.
- **One rule, in one place** (`src/sync/linking.ts`): `runSyncJob` asks it for every job, before anything is written or sent. A pair whose turn hasn't come ends there, whether an approval, a profile edit, the sweep or the recheck reached it. It's never linked, created in EH, sent a full sync or messaged, and nothing is stored that would stop it linking later. The sweep, the recheck, the digest and the link stage read the same rule.
- **The sweep makes the links**, as `link` jobs: every confirmed pair that may link and has never synced, whatever their pack's status, Held or not, once per save. A pair queued before it was taken off the list is then only a person with no pair, and the approval gate stops it. As an `approval` job it would have been created in EH unapproved.
- **Starting and releasing let waiting pairs be queued again.** An approval while they wait marks them queued though nothing linked.
- **A waiting pair marked "New hire, not this person" has their approval seen again** by the next sweep, as the one that came while they waited did nothing. Someone only taken off the list doesn't: nobody has said they aren't in EH, so the link stage tells the admin they'd sync at their next profile edit.
- **One message when the trial is done**, once every trial pair has linked or couldn't, and one weekly digest line while pairs wait for the admin.
- **Not affected:** new hires, people marked "New hire, not this person", Linked employees, and links by a Payroll ID copied into Connecteam (ADR-0011), which still happen at approval.

### Why linking without approval is safe

- The link itself writes only the External ID.
- What follows sends only the units that changed since the Baseline (ADR-0009), and the admin chose Keep EH's or Use Connecteam's for the rest when confirming (ADR-0014).
- A half-filled bank account or address isn't sent (ADR-0009).

### Side effects, and why each is safe to re-run (ADR-0007)

1. **Start and release** each write the state last, so a script cut off partway leaves the state where it was. Running either again writes the same thing.
2. **A trial or released link** is the same link as before, with the same claims.
3. **The trial finished message** is claimed for good, by when the trial started, before it's sent. A failed send releases the claim and the next tick sends it.

## Consequences

- A blocked trial pair counts as done, so it never stops the release.
- A trial person who is archived in Connecteam before they link leaves the trial unfinished, so its message isn't posted. The admin can still release. Once a job has found them archived, the counts of waiting pairs leave them out, and the sweep queues their pair again when they're unarchived (#263).
- The trial can't be repeated, and there's no going back to it: a fault found after the release is what the Emergency stop is for.
- After an update, pairs that were waiting for approval wait for the link stage instead, even if their pack is already approved.
- `link_trial` is a new table (migration 0012) and nothing else changes, so the old Worker runs safely on the new database. Until the new one is deployed, though, the old one still links at approval.
