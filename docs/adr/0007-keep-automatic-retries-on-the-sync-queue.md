# Keep automatic retries on the sync queue: every write is idempotent or claimed

## Status

accepted

## Context

`wrangler.jsonc` gives the `eh-payroll-sync-queue` consumer `max_retries: 5`, with a
dead-letter queue that raises a **System alert**. The integration playbook
(`../CLAUDE.md`, "Never auto-retry a non-idempotent write") says a consumer that
writes third-party data should use `max_retries: 0` and tell a human instead:
a queue retry re-runs the whole message, so after a partial failure it can
write the same records twice.

A Sync job is retried in two ways:

1. **It asks for one.** `runSyncJob` returns `status: "retry"` when Connecteam
   or Employment Hero is unavailable or returns an unexpected error, or when a
   Connecteam message fails to send (#89). Every such return happens before
   the link or audit row is saved. Earlier side effects are the EH write
   (row 1 below) and any message that already went out, which its claim
   stops the retry from repeating.
2. **It crashes partway**, from an unexpected throw or the Worker being evicted
   before the ack. The queue redelivers the message and the whole job runs
   again from the start. This is the case the playbook warns about.

The rule applies only if a re-run can repeat something. So every side effect
of `runSyncJob` and the dead-letter handler (`src/sync/consumer.ts`) is listed
below, with what a full re-run does to it.

| # | Side effect | How it is written | On a re-run of the same job | Verdict |
|---|---|---|---|---|
| 0 | Pre-create check (ADR-0010) | Before a create only: up to three filtered `GET /employee/unstructured` calls | Read only | — |
| 1 | **Employment Hero employee record** | `upsertByExternalId`: `GET …/externalid/{id}`, then `POST ?matchType=None` if absent or `PUT` if present | If EH applied a write we never saw the answer to (e.g. a timeout), the re-run's `GET` finds it and `PUT`s the same payload. No second employee. `matchType=None` turns EH's merge off, so a create never lands on someone else's record | Idempotent |
| 2 | Read-back of the record | `GET` | Read only | — |
| 3 | **Correction message** to the employee, plus their **Direct manager** on cycle 3+ | One `sync_meta` claim per recipient (user + mapped-payload hash, 1 h), taken **before** sending. Employee: claim, send, then bump the cycle. Manager: its own claim, then send. A failed send releases its claim and the job retries (#89) | A claim that's held is skipped: no second message and no second cycle bump (#58). A released claim is sent by the retry | At most once per recipient |
| 4 | Failure-cycle count | `advanceCycle` | Correction: inside the employee claim, after the send succeeds (row 3). OK / Manual follow-up: set to 0, which can repeat | Idempotent |
| 5 | **Manual-follow-up notice** to the alerts channel | Claim (user + reasons, 12 h) before sending; released on a failed send, and the job retries | Not re-sent once sent | At most once |
| 6 | **Collision alert** to the alerts channel | Claim (1 h) before sending; released on a failed send, and the job retries before its audit row | Not re-sent once sent | At most once |
| 6a | **Success message** to the employee (#71): first successful sync, or a fixed Correction | One claim (user + mapped-payload hash, 1 h) covering both wordings, taken before sending and **before** the cycle reset; released on a failed send, and the job retries with the cycle still open | Not re-sent once sent; a retry after the cycle reset would pick the other wording, but finds the same claim held. In a burst a first sync's Admin success notice is claimed and rolled up instead of sent (row 6h), still before the cycle reset | At most once |
| 6b | **Existing-match notice** to the alerts channel, for a Held employee (ADR-0010) | One claim per part (user + candidates and keys, 7 days, `HELD_NOTICE_DEDUPE_MS`) before sending; released on a failed send, and the job retries before any row is written. No EH write on this path | The check runs again (row 0) and finds the claims held: not re-sent once sent | At most once |
| 6c | **Link** of a confirmed pair, or on a first approval by a copied Payroll ID (ADR-0009, #150): `PUT` of the Payroll ID only to the confirmed EH employee | Before the write, `GET …/externalid/{id}` and `GET …/unstructured/{ehId}` re-check that employee | Once EH holds the Payroll ID, the re-check finds it and skips the write. A `link_put` marker in `sync_meta`, set after the write, tells the Link notice that this sync set it. A different Payroll ID, this one on another employee, or a rejected PUT writes nothing more and alerts the admin | Idempotent |
| 6d | **Link notice**, or the **Can't-link alert**, to the alerts channel | Claim before sending (Link notice: user + EH id + confirmation, 1 h; Can't-link alert: user + EH id + reason + confirmation, 7 days, ADR-0016; a link by a copied External ID has no confirmation, so its key has none); released on a failed send, and the job retries before any row is written. Both can roll up instead (row 6h). The link stage releases a saved pair's Can't-link claims (a `sync_meta` write from the setup wizard, not the queue), so its next run posts again | Not re-sent once sent | At most once |
| 6e | Linked state: `employee_map` row with `linked_at` and the Baseline, and the `pending_link` delete | One D1 batch (`completeLink`), after the Link notice | Same values. Once saved, the stale-event guard skips the job, and a Linked employee never takes the full-sync path. The batch means no re-run finds them synced but not linked | Idempotent |
| 6f | **Payroll-ID-changed alert** to the alerts channel (ADR-0011, #166): the mapped Payroll ID differs from the one stored at first sync | Claim (user + the new value, never expires) before sending; released on a failed send, and the job retries before any EH call or row | Not re-sent once sent, and a later edit with the same new value doesn't repost it | At most once per new value |
| 6g | Stored match key: `employee_map.external_id` (ADR-0011) | Written with row 7 or 6e when EH accepted the key, and only if the row has none (`coalesce`) | Same value, or the earlier one kept | Idempotent |
| 6h | **Bulk-summary roll-up** of an Existing-match, Link, Can't-link or first-sync Admin success notice, in a burst (ADR-0013, ADR-0016, #193, #199, #227): a `notice_rollup` row instead of the send | The burst is counted before the claim. Written after the notice's claim (rows 6a, 6b, 6d); a failed write releases a rolled-up notice's claim and the job retries. A notice that's sent is recorded only once the send reports `ok` | The claim is held, so the re-run neither sends nor records it again. Same row, same values | Idempotent |
| 6i | **Super-not-sent notice** to the alerts channel (ADR-0009, #266): super newly filled in for a Linked employee, a Baseline from before #266, and a different fund already in EH | Claim (user + mapped-payload hash, 12 h) before sending; released on a failed send, and the job retries before any row or EH write | Not re-sent once sent. Super is then in the Baseline, so later jobs don't reach it | At most once |
| 6j | **Self-managed-fund notice** to the alerts channel, for a Linked employee (ADR-0009) | Claim (user + the ABN's keyed fingerprint + the event's time, 12 h) before sending; released on a failed send, and the job retries before any row or EH write. The Baseline moves only after it | Not re-sent once sent. Once the Baseline moves, the fund is no longer new | At most once |
| 6k | **Putting back a Linked employee's address** EH blanked (ADR-0009): a `PUT` of the address read just before row 1's write, up to 4 tries over about 15 s, each checked with a `GET` | An `address_write` marker in `sync_meta` (a time, never the address) is claimed in one step before the old address is read, so only one job at a time writes a person's address, unless one runs past a minute. Each job clears only the marker it set, or one it found and checked: once EH is seen to hold an address, or had none to lose. A job that can't tell leaves it set | The old address was only in memory. A job that finds the marker reads EH, before anything but the stale-event guard could end it: address there, it carries on; blank, it's lost, so row 6l goes out first. A marker under a minute old may be another job's still running, so the job retries later | Idempotent; a crash between the two writes loses the address, and the admin is told |
| 6l | **Address-lost alert** to the alerts channel, also sent when the job dead-letters with the marker set | Claim (user + the marker's time, never expires) before sending; released on a failed send, and the job retries before any EH write. The marker is cleared after it. On a dead-letter EH isn't asked and a failed send can't be retried (row 10), so the marker stays for the next sync | Not re-sent once sent | At most once per interrupted write |
| 7 | `employee_map` link (`lastSyncedTs`, `lastPayloadHash`, `lastOutcome`) | Upsert of one row. A hold saves `existing_match` with no EH id and no payload hash, so the same profile re-runs once the admin resolves it | Same values. Once saved, the stale-event guard (and, except on a hold, the payload hash) skips any later redelivery of this job before step 1 | Idempotent |
| 8 | `sync_log` audit row | `INSERT`, written last | Normally skipped by row 7's guard. **Exception:** the collision and Can't-link paths don't save a link, so a redelivery appends a second identical `collision` row | Audit only; can repeat on collisions |
| 8a | Archived in Connecteam (#263): an `archived_user` row and one `archived` audit row, or the row's delete once Connecteam returns them | One D1 batch; the audit row goes in only while there's no `archived_user` row. The job never clears the pending link's `queued_at`: the sweep would queue a second job beside it. Only the daily recheck does | Same values, and no second audit row | Idempotent |
| 8b | A Held employee's place in the recheck's order (`employee_map.updated_at`, #263) | One `UPDATE` after every job that doesn't ask for a retry, and on a dead-letter | They go to the back again | Idempotent |
| 9 | `acked_total` counter | Bumped once per batch, after the acks | A crash between an ack and the bump under-counts. The `/health` `queueBacklog` gauge can then stay above 0 | Gauge drift only |
| 10 | Dead-letter queue: **System alert**, `dead_letter` audit row, integrator alert | Alert claimed (1 h); a failed send releases the claim (can't retry, the DLQ always acks), so the next dead-letter for that user posts it; row `INSERT`; integrator alert de-duplicated per user (1 h, `src/index.ts`) | No repeated alerts; the row can repeat if the DLQ itself redelivers | At most once / audit |
| 11 | Cron: **Bulk summary** to the alerts channel (ADR-0013), not part of a job Its people are picked first (stamped with this summary, in one statement), then it's claimed (kind + that stamp) and sent; released, with its people put back to waiting, on a failed send. Its people stop waiting only after it goes out | A tick that crashed partway left them stamped: the next tick clears them if the claim is held, or puts them back if not. Never counts anyone twice | At most once |
| 12 | Cron: **trial finished** message to the alerts channel (ADR-0018), not part of a job | Claim (when the trial started, never expires) before sending; released on a failed send, so the next tick sends it | Not re-sent once sent | At most once |
| 13 | Cron: **sync stopped** alert to the alerts channel, while the field map can't be used (ADR-0019), not part of a job | Claim (one for the whole sync, 24 h) before sending; released on a failed send, and once the map works again | Not re-sent within the day | At most once a day |
| 14 | Cron: **part-filled details** notice to the alerts channel (ADR-0021), not part of a job | Claim (user + when the wait began, never expires) before sending; released on a failed send, so the next tick sends it. The wait is then marked as told | Not re-sent once sent | At most once per wait |
| 15 | Cron: someone **included again** (ADR-0021) is queued, then their `not_included` row is deleted | The queue send comes first | A second job finds nothing left to send | Idempotent |

Nothing a person or Employment Hero sees can be duplicated by a re-run. One
thing can be lost: an address EH blanked, if the job dies before putting it
back (row 6k). The only repeatable writes are an audit row on the collision
path and a health counter.

## Decision

**Keep `max_retries: 5` on `eh-payroll-sync-queue`.** This is a documented exception
to the playbook's "never auto-retry" rule. The rule exists to prevent
duplicated third-party writes, and this consumer has none:

- **The third-party writes are an upsert** keyed by the Connecteam user id
  (EH `externalId`), **and the link's Payroll-ID `PUT`**, re-checked before
  it's sent. Re-running either converges on the same record.
- **Every human-facing message is claimed before it is sent**, so a re-run
  skips it. Messages are at-most-once.
- **Everything else** is an idempotent upsert, an audit row, or a gauge.

The other half of the rule, surfacing failure to a human, is already met:
after the last retry the job dead-letters and the alerts channel gets a System
alert (row 10).

`max_retries: 0` would make things worse here. Almost every real failure is
transient: Connecteam or Employment Hero rate-limiting, a 5xx, a timeout. With
no retries, each blip would dead-letter the job, post a System alert, and
need someone to re-sync the employee by hand, where a retry seconds later
would have succeeded.

## Considered options

- **`max_retries: 0` + DLQ → System alert (the playbook default):** rejected for
  this consumer. It guards against duplication that can't happen here (see the
  table) and turns every transient fault into manual work.
- **Keep retries but make the remaining non-idempotent rows idempotent** (row 8's
  collision audit row, row 9's counter): not needed for this decision. They
  affect an audit trail and a gauge, never a person or EH.

## Consequences

- **An invariant for future changes:** any new side effect in `runSyncJob` must
  be idempotent, or claimed before it happens, like rows 3, 5, 6, 6b and 6d (a
  roll-up, row 6h, comes after the claim of the send it replaces). Otherwise
  this decision must be revisited. `src/sync/consumer.ts` points here.
  (`wrangler.jsonc` deliberately has no comment: the live deploy folder keeps
  its settings as uncommitted edits to that file, and upstream changes to it
  would block updating that folder.)
- **A failed send is retried, not lost (#89).** Every send's result is
  checked. On failure the claim is released, a `message_send_failed` event is
  logged, and the job returns `status: "retry"` before saving its link, so the
  queue redelivers it and the retry sends the message. If Connecteam stays
  down through every retry, the job dead-letters to a System alert. Each
  recipient of a Correction has its own claim, so a failed manager DM is
  retried without DMing the employee again. The cycle is bumped only after the
  employee DM succeeds, so a failed send never double-bumps it.
- **At-most-once still has a cost, now narrower:** a crash *between* a claim
  and its send (the Worker evicted mid-send) still loses that message. The
  re-run sees the claim and skips it. A crash between the employee DM and the
  cycle bump leaves the count one short (the message did go out). Both need an
  eviction in a window of milliseconds; a send that *reports* failure, the
  common case, is covered above.
- **Retries back off, and the total window is known (#90).** With no delay,
  Cloudflare redelivers a retried message in the next batch, so the five
  retries could be spent within seconds. `dispatchBatch` now retries with
  `message.retry({ delaySeconds })` from `retryDelaySeconds(attempts)`:
  30 s, 60 s, 2 min, 4 min, 8 min (doubling, capped at 8 min). The sixth and
  last delivery runs about **15.5 minutes** after the first. A job that is
  still failing then dead-letters. That covers a 5-minute Employment Hero or
  Connecteam outage with room to spare. The delay is set in code, not as
  `retry_delay` in `wrangler.jsonc`, so the live deploy folder's file is
  untouched.
- **The retry window must stay inside the claim windows.** (A job held because the
  field map can't be used is the one exception: ADR-0019.) A retried message
  must arrive while its claims are still held, or a late retry could re-send
  a message. The shortest is 1 h (Correction, Collision, System alert), so
  15.5 min leaves a wide margin. `test/sync-consumer.test.ts` reads
  `max_retries` from `wrangler.jsonc` and fails if the window passes half of
  the Correction claim or drops below 5 minutes. If you raise `max_retries`,
  that test tells you whether the backoff still fits.
- **The playbook rule still holds as the default** for other integrations under
  `../` (e.g. a write-per-record importer with no upsert key). This ADR is the
  record of why this consumer is the exception. A client's IT person asking
  "why does it retry?" can be pointed here.
