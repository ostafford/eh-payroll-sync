# Can't-link alerts are posted weekly and join the Bulk summary

## Status

accepted. Amends ADR-0013.

## Context

A Can't-link alert says that a link the admin confirmed in the link stage can't be made: nothing was written, and the person stays unlinked. Every Connecteam edit re-runs the link, and the daily recheck re-queues the person too, so it comes back for as long as they stay blocked. It was de-duplicated for 12 hours, like a Manual-follow-up notice, and a client saw it repeat (#214). ADR-0013 left it out of the Bulk summary, so a go-live where many confirmed pairs block (one wrong match-key setting, ADR-0011's copied-field mode, can block all of them) would flood the channel one by one, the problem ADR-0013 was written to fix.

A blocked person already shows as `broken` in `GET /status` and in the weekly status digest, with the reason. That's the standing reminder.

## Decision

Decided in #218, built in #227.

- **Once a week.** The alert is claimed per person + EH employee + reason, then held for 7 days (`HELD_NOTICE_DEDUPE_MS`, the same as the Existing-match notice). The digest's Broken list is the reminder in between.
- **Re-saving the pair clears it.** Every link-stage save releases the Can't-link claims of each pair on the Link list, changed or not (`clearLinkBlockedSql`, by the claim's key prefix), so a re-run that still blocks alerts straight away, even when the admin fixed the other record in EH and changed nothing on the list. `confirmed_at` isn't renewed for an unchanged pair: the link screen shows it as when the pair's Baseline was taken. The claim is also keyed by `confirmed_at`, so a changed pair gets a fresh claim either way. A link by a copied External ID (no pending link) is keyed without it.
- **A fourth Bulk summary kind, `link_blocked`.** It follows ADR-0013's rules unchanged: the first 3 within 10 minutes are sent, and the rest are claimed and counted in one summary: "N more links blocked: re-run the link stage (`GET /status` lists each)". It's a count only, never names.
- **Wording.** Each reason says what's wrong, then what to do, in #217's words (EH External ID, Connecteam User ID, EH employee), never "Payroll ID". The last sentence depends on the fix and the pending link. A pair saved unchanged keeps its Baseline (#230), and so does one whose only change is the replace choice (the link stage writes just `external_id_to_replace`, keeping its Use Connecteam's picks), so edits made while blocked are sent once they link. A pair changed otherwise (another EH employee) takes a new Baseline at re-confirmation, so they're sent only if the admin picks them in the Edit pop-up. So with a Baseline: where the fix keeps the pair (EH rejected the ID) the alert says the edits will be sent; where it always changes it (linked to someone else) it says re-confirming lets them choose what's sent; where it offers both (replace it, or pick someone else; fix the other EH record, or link to it; make a check agree, or pick someone else) it says which happens for each. A replace with no agreeing check is dropped by the link screen, so that alert tells the admin to make a check agree first. Without a Baseline, any re-run takes one. This narrows #227's example, which promised the edits for a different External ID. A link by a copied External ID has no pair in the link stage, so its alert says nothing about edits; nor does one whose EH employee is gone, since the fix is a new pair, confirmed afresh. EH and Connecteam ids only, never an External ID's value.

ADR-0013's "not rolled up" list no longer includes the Can't-link alert.

## Consequences

- **An admin who ignores the first alert hears again only weekly** (or from the digest), not on every edit.
- **In a burst, per-person reasons leave the channel** after the first 3: they're in `GET /status` and the link stage, as for Held employees.
- **A save writes to `sync_meta` even when the Link list doesn't change**, to release those claims; the stage still says "No changes to the Link list". The link stage now depends on the claim's key format, shared through `noticeKindPrefix` and pinned by a test. The release is one statement with an `IN` list of user ids, not one `OR` per pair: D1 caps an expression's depth at 100, so that failed at about 99 pairs (found 2026-11-29, tested on local D1 with 2,000).
- **The status detail changes wording** (`has a different EH External ID` and so on), and the detail is part of the claim's key, so a person blocked before the deploy may get one more alert after it.
- **Retry-safe (ADR-0007), as for the other kinds.** The burst is counted before the claim; a failed send releases the claim and fails the job, so its retry posts it; a failed roll-up record releases the claim, so the retry rolls it up. The `collision` audit row is written after the claim, and a duplicate one on a retry is harmless.
