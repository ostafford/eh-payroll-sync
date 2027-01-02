/**
 * The end-to-end sync for one queued job (issue #6). Given a Connecteam user id
 * it: resolves the user, maps them, upserts the Employment Hero record, reads it
 * back, runs {@link decide}, drives the failure-cycle state machine, sends any
 * message, and records the link + audit row. Replaying an old or unchanged event
 * is a no-op.
 *
 * Everything it touches is injected ({@link SyncDeps}) so it runs unchanged in a
 * unit test with fakes or in the Worker with real clients and D1. It never
 * throws for an expected retryable fault - it returns `status: "retry"` and lets
 * the queue handler call `message.retry()`.
 *
 * The queue retries a job up to 5 times, with a growing delay
 * ({@link retryDelaySeconds}), re-running it from the start. That is
 * only safe because every side effect below is idempotent (the EH upsert, the
 * link) or claimed before it happens (each message). A new side effect must be
 * one or the other - see docs/adr/0007. Every send's result is checked: a
 * failed one releases its claim and the job returns `status: "retry"` (#89).
 */
import type { SyncJob } from "./job.js";
import type { FieldMap } from "../mapping/schema.js";
import { FOLLOW_UP } from "../mapping/rules.js";
import {
  applyFieldMap,
  leftOutBy,
  type ConnecteamUser as MappingUser,
  type MappingResult,
  type PayloadValue,
} from "../mapping/apply.js";
import type { ConnecteamClient } from "../connecteam/client.js";
import type { CtResult, PayRate } from "../connecteam/types.js";
import type { EhPayrollClient, EhResult } from "../eh/client.js";
import type { EhEmployee, EhEmployeePayload, EhSuperFund } from "../eh/types.js";
import {
  decide,
  compareReadBack,
  auditDetail,
  correctionFieldsFromAudit,
  type SyncDecision,
  type ReadBackResult,
} from "./decide.js";
import {
  correctionMessages,
  managerEscalationMessage,
  followUpNoticeMessage,
  systemAlertMessage,
  collisionAlertMessage,
  correctionTopics,
  firstSyncMessage,
  correctionFixedMessage,
  adminFirstSyncMessage,
  adminCorrectionFixedMessage,
  existingMatchMessages,
  PAYROLL_ID_TYPO_HINT,
  stillHasPayrollIdHint,
  copyPayrollIdHint,
  linkNoticeMessage,
  linkBlockedMessage,
  payrollIdChangedMessage,
  clearedFieldsMessage,
  baselineKeyChangedMessage,
  superNotSentMessage,
  smsfAddedMessage,
  addressLostMessage,
  type LinkBlock,
  type LinkBlockContext,
  type PersonRef,
} from "./messages.js";
import { runPreCreateCheck, existingMatchDetail, compareKeys, isTerminated, unlinkedDetail, type ExistingMatch, type MatchKey } from "./precheck.js";
import { advanceCycle, directManagerUserId, MANAGER_ESCALATION_CYCLE } from "./cycles.js";
import { payloadHash } from "./canonical.js";
import {
  baselineKeyId,
  changedUnits,
  clearedFields,
  heldUnits,
  isSameFund,
  newUnits,
  superUndecided,
  takeBaseline,
  unitOf,
  UNIT,
  withSuperBlank,
  type GroupUnit,
  type PayRunKey,
} from "./baseline.js";
import {
  beginAddressWrite,
  clearAddressMarker,
  hasNoAddress,
  heldAddress,
  isAddressBlanked,
  isAddressWriteRunning,
  readAddressMarker,
  restoreAddress,
  throwAsRetryable,
  type AddressWrite,
} from "./address.js";
import { unitLabel } from "./labels.js";
import { logEvent } from "../log.js";
import {
  noticeKey,
  shouldPostNotice,
  releaseNotice,
  sendClaimed,
  type NoticeKind,
  FOLLOW_UP_NOTICE_DEDUPE_MS,
  HELD_NOTICE_DEDUPE_MS,
  SYSTEM_ALERT_NOTICE_DEDUPE_MS,
  CORRECTION_NOTICE_DEDUPE_MS,
  NO_EMPLOYEE,
} from "./notices.js";
import type { ArchivedGateway, Baseline, EmployeeLink, LinkGateway, PendingLink, RollupGateway, RollupKind, SyncGateway, SyncOutcomeLabel, Unlinked } from "./gateway.js";
import { hasSyncedBefore, inEhThroughSync, isConfirmedPair, linkPutKey, linkReplacedKey } from "./linking.js";
import { inBurst } from "./rollup.js";
import { notePartFilled } from "./waiting.js";

export interface SyncDeps {
  ct: Pick<
    ConnecteamClient,
    "getUser" | "getPayRate" | "sendDirectMessage" | "sendChannelMessage"
  >;
  eh: Pick<EhPayrollClient, "upsertByExternalId" | "getByExternalId" | "findEmployees" | "getEmployee" | "setExternalId" | "listSuperFunds">;
  /**
   * `getPendingLink`: a confirmed pair is linked once `mayLinkNow` says it's
   * their turn (#258), and a "New hire, not this person" row skips the
   * Pre-create check.
   * `isUndecided`: left undecided in the link stage, so held, not created (#264).
   * `unlinkedFrom` / `isNotIncluded`: who the admin unlinked or left out (#312, ADR-0021).
   * `countRecentNotices` / `recordNotice`: a burst of Existing-match, Link or Admin success
   * notices rolls up into one Bulk summary (#193, #199).
   * `markArchived` / `clearArchived`: who Connecteam no longer returns (#263).
   */
  store: SyncGateway &
    Pick<LinkGateway, "getPendingLink" | "isUndecided" | "unlinkedFrom" | "clearUnlinked" | "isNotIncluded" | "mayLinkNow" | "completeLink" | "saveBaseline"> &
    Pick<RollupGateway, "countRecentNotices" | "recordNotice"> &
    Pick<ArchivedGateway, "markArchived" | "clearArchived">;
  /** `BASELINE_KEY`: keys a Linked employee's Baseline fingerprints (ADR-0009). */
  baselineKey: string;
  fieldMap: FieldMap;
  /** Connecteam conversation id for the "EH Sync Alerts" channel. */
  adminChannelId: string;
  /** Overridable clock for the audit timestamp. */
  now?: () => number;
  /** Overridable wait between tries at putting an address back. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional: also notify the integrator when a job dead-letters. Best-effort. */
  onSystemAlert?: (info: { ctUserId: number; reason: string }) => Promise<void>;
}

export type SyncJobStatus =
  | "synced"
  | "correction"
  | "follow_up"
  | "skipped"
  | "retry"
  | "collision"
  | "excluded"
  /** A Held employee: the Pre-create check found them already in EH, or the link stage left them undecided (ADR-0010). */
  | "held";

export interface SyncJobOutcome {
  status: SyncJobStatus;
  /** Redaction-safe explanation: skip reason, retry reason, or the decision detail. */
  reason: string;
  ehEmployeeId?: string;
  managerNotified?: boolean;
  /** A follow-up decision whose channel notice was suppressed as a recent duplicate. */
  noticeSuppressed?: boolean;
}

export async function runSyncJob(job: SyncJob, deps: SyncDeps): Promise<SyncJobOutcome> {
  const outcome = await attemptSync(job, deps);
  // Here, not on each path: one that ends without saving their row (a blocked
  // pair, say) would keep them at the front of the recheck's Held slots (#263).
  if (outcome.status !== "retry") await deps.store.moveHeldToBack(job.ctUserId);
  return outcome;
}

async function attemptSync(job: SyncJob, deps: SyncDeps): Promise<SyncJobOutcome> {
  const now = deps.now ?? Date.now;
  const { ctUserId, eventTimestamp } = job;

  // The pending link is read before the row: a job running alongside may link
  // them between the two reads, and must then be found linked, not neither.
  // The undecided mark is read before both: one the admin clears by deciding
  // while this job runs must hold them, not create them (#264).
  const markedUndecided = await deps.store.isUndecided(ctUserId);
  const onList = await deps.store.getPendingLink(ctUserId);
  const link = await deps.store.getEmployeeLink(ctUserId);
  // Read after the row, so one read just before they were unlinked isn't acted on (#312).
  const unlinked = await deps.store.unlinkedFrom(ctUserId);
  const pending = decidedSince(onList, unlinked);
  const pair = isConfirmedPair(pending, link) ? pending : null;

  // A confirmed pair links only when its turn comes (#258, ADR-0018),
  // whatever queued the job. Until then the job ends here, before it asks
  // Connecteam or EH anything: nothing is written, stored or sent, so nothing
  // stops the same edit going at the link.
  if (pair && !(await deps.store.mayLinkNow(ctUserId))) {
    return { status: "skipped", reason: "confirmed pair: its turn to link hasn't come" };
  }

  // A `profile_update` job is the `user_updated` webhook firing - which fires on
  // every field save, including mid-onboarding, before a pack is ever Approved
  // (ADR-0002: the webhook only covers "ongoing edits AFTER approval"). Without
  // this gate, filling in one field at a time during onboarding would run a
  // full sync - and send a Correction/Manual-follow-up - on every keystroke's
  // worth of save, for data that was never meant to reach EH yet. `approval`
  // jobs are never gated here: the sweep only ever enqueues one the instant it
  // observes the completed transition, so it IS the approval signal (or for
  // someone approved before: a new hire on the Link list, or a Held employee).
  //
  // Pre-existing employees don't wait for approval (#258): a confirmed pair
  // whose turn it is (an edit is what retries a blocked link once its cause is
  // fixed in EH), and a Linked employee, whose sync sends only what changed.
  // A sweep's `link` job is gated too: if its pair is gone, they're a new hire.
  if (job.reason !== "approval" && !pair && link?.linkedAt == null && !(await deps.store.hasBeenApproved(ctUserId))) {
    return { status: "skipped", reason: "onboarding pack not yet approved" };
  }

  // Ordering / replay: last-write-wins on the Connecteam event time.
  if (link?.lastSyncedTs != null && eventTimestamp <= link.lastSyncedTs) {
    return { status: "skipped", reason: "stale or duplicate event" };
  }

  // An earlier job may have died while writing their address, leaving it blank
  // in EH. Checked before anything about the person can end this job: they may
  // since have undone the edit, or been deleted or left out of the sync.
  if (link?.linkedAt && !unlinked) {
    const stop = await checkInterruptedAddressWrite(deps, link, now);
    if (stop) return stop;
  }

  // The admin left this one person out (#312). After the check above: an
  // address the sync may have blanked is still the admin's to know about.
  if (await deps.store.isNotIncluded(ctUserId)) return { status: "skipped", reason: "not included: left out by the admin" };

  // Resolve the Connecteam user. A missing user is skipped, not a failure -
  // some onboarding assignments point at users that no longer exist.
  const userRes = await deps.ct.getUser(ctUserId);
  if (userRes.outcome === "retryable") return { status: "retry", reason: `connecteam unavailable: ${userRes.detail}` };
  if (userRes.outcome === "error") return { status: "retry", reason: `connecteam error ${userRes.status}` };
  if (userRes.data === null) {
    await deps.store.markArchived(ctUserId, now());
    return { status: "skipped", reason: "connecteam user no longer exists" };
  }
  await deps.store.clearArchived(ctUserId);
  const user = userRes.data;
  const person: PersonRef = { ctUserId, firstName: user.firstName, lastName: user.lastName };

  // Left out of the sync by choice (rules.exclude), e.g. an employee type that
  // isn't paid through payroll: no EH call, no message. Recorded once, by field
  // name only (never the answer), so the status digest can count them.
  const excludedBy = leftOutBy(user as unknown as MappingUser, deps.fieldMap);
  if (excludedBy) {
    if (link?.lastOutcome === "excluded") return { status: "skipped", reason: "left out of the sync by choice" };
    const detail = `excluded: ${excludedBy}`;
    await deps.store.saveEmployeeLink({
      ctUserId,
      ehEmployeeId: link?.ehEmployeeId ?? null,
      lastSyncedTs: eventTimestamp,
      lastPayloadHash: null,
      lastOutcome: "excluded",
    });
    await deps.store.appendSyncLog({ ctUserId, at: now(), outcome: "excluded", detail });
    return { status: "excluded", reason: detail };
  }

  // Unlinked (#312): nothing until the admin decides, and a new hire still
  // waits for approval, as the daily recheck runs Held people as if approved.
  // After the checks above, so someone archived or left out isn't left waiting.
  if (unlinked && (pending === null || (!pair && !(await deps.store.hasBeenApproved(ctUserId))))) {
    if (link?.lastOutcome === "excluded") {
      await deps.store.saveEmployeeLink({ ctUserId, ehEmployeeId: null, lastSyncedTs: eventTimestamp, lastPayloadHash: null, lastOutcome: "existing_match" });
      await deps.store.appendSyncLog({ ctUserId, at: now(), outcome: "existing_match", detail: unlinkedDetail(unlinked.ehEmployeeId) });
    }
    return { status: "skipped", reason: "unlinked: waiting for the admin's decision, or for a new hire's approval" };
  }

  // Per-employee pay rate (issue #42): only when the client opted in via
  // `employmentHero.perEmployeeRate`. `applyFieldMap` is pure, so the network
  // call happens here and the result is passed in.
  let payRate: PayRate | null | undefined;
  if (deps.fieldMap.employmentHero.perEmployeeRate) {
    // Ask for the rate effective on the event date. The API returns one
    // `payRate` per user for the window; a same-day window = "the rate that
    // applies now". (Widen this if the live API rejects start == end.)
    const day = new Date(eventTimestamp).toISOString().slice(0, 10);
    const rateRes = await deps.ct.getPayRate(ctUserId, { startDate: day, endDate: day });
    if (rateRes.outcome === "retryable") {
      return { status: "retry", reason: `connecteam pay-rates unavailable: ${rateRes.detail}` };
    }
    if (rateRes.outcome === "error") {
      return { status: "retry", reason: `connecteam pay-rates error ${rateRes.status}` };
    }
    payRate = rateRes.data;
    if (payRate && Array.isArray(payRate.resourcesRates) && payRate.resourcesRates.length > 0) {
      // Per-resource overrides don't map to EH's single `rate` - we use
      // `defaultRate` and just note that overrides exist (redact drops values).
      logEvent({
        evt: "payrate_resource_overrides",
        ctUserId,
        rateType: payRate.rateType,
        overrides: payRate.resourcesRates.length,
      });
    }
  }

  let mapped = applyFieldMap(user as unknown as MappingUser, deps.fieldMap, { payRate });
  // A Linked employee's self-managed super fund isn't in the payload, so it's
  // hashed with it: a new one must get past the identical check below. The job
  // that makes the link uses this hash too, so its redelivery, which finds them
  // linked, finds the same claims held (ADR-0007).
  const linkedHash = await payloadHash(mapped.smsfAbn ? { ...mapped.payload, smsfAbn: mapped.smsfAbn } : mapped.payload);
  const hash = link?.linkedAt ? linkedHash : await payloadHash(mapped.payload);
  // The Payroll ID to match EH by: the one stored at their first sync or
  // link, so a later edit to the field it came from can't re-key them
  // (ADR-0011). Someone never synced takes the freshly mapped one.
  const matchKey = link?.externalId ?? mapped.externalId;

  // Identical to the state we last processed. Connecteam fires one webhook per
  // changed field, so a multi-field edit is a burst of deliveries that all
  // resolve to the same mapped payload; run it once. This also stops an
  // employee stuck in a correction loop from being re-messaged (and their
  // failure cycle re-bumped) once per delivery in the burst. `lastPayloadHash`
  // is now stored on every terminal outcome, not only clean ones, except a
  // hold (see holdExisting) and a left-out person. Not for a confirmed pair:
  // that state is from before they were confirmed (say, a Correction), and
  // linking them is new work.
  if (!pair && link?.lastPayloadHash && link.lastPayloadHash === hash) {
    return { status: "skipped", reason: "identical to the last processed state" };
  }

  // Their key changed in Connecteam since it was fixed: keep the stored one,
  // and tell the admin once per new value. Before anything is written, so a
  // failed send retries the whole job.
  if (matchKey !== mapped.externalId) {
    const key = await noticeKey("payroll_id_changed", ctUserId, [mapped.externalId]);
    if (await shouldPostNotice(deps.store, key, "forever", now())) {
      const text = payrollIdChangedMessage(person);
      const sent = await sendClaimed(deps.store, key, ctUserId, "payroll_id_changed", () =>
        deps.ct.sendChannelMessage(deps.adminChannelId, text),
      );
      if (!sent) return sendFailed("payroll_id_changed");
    }
  }

  // A Linked employee never gets a full-profile sync (ADR-0009): that would
  // overwrite what EH holds for them. Only what changed since their Baseline goes.
  if (link?.linkedAt) {
    return syncChangedUnits(deps, { link, user, person, mapped, payRate, matchKey, hash, eventTimestamp, now });
  }

  // A confirmed pair whose turn it is (ADR-0009, ADR-0018) is linked now.
  // Only the Payroll ID is written, then what changed since they were confirmed.
  if (pair) {
    // One made under another BASELINE_KEY can't be compared: the link takes
    // its Baseline now, as for a pair confirmed before they were stored (#230).
    const confirmed = pair.baseline?.keyId === (await baselineKeyId(deps.baselineKey)) ? pair.baseline : null;
    const linked = await makeLink(deps, {
      person,
      link,
      ehEmployeeId: pair.ehEmployeeId,
      externalId: matchKey,
      payload: mapped.payload,
      unmapped: mapped.issues.map((i) => i.ehField),
      smsfAbn: mapped.smsfAbn,
      held: heldUnits(mapped, deps.fieldMap),
      confirmed,
      confirmedAt: pair.confirmedAt,
      externalIdToReplace: pair.externalIdToReplace ?? null,
      hash: linkedHash,
      eventTimestamp,
      now: now(),
    });
    // Linked against the Baseline taken at confirmation (#230): what changed
    // since goes now, through the changed-units sync. A retry after a crash
    // here finds them linked and runs that sync itself.
    if (linked.status !== "synced" || !confirmed) return linked;
    const row = await deps.store.getEmployeeLink(ctUserId);
    if (!row?.linkedAt) return linked;
    const synced = await syncChangedUnits(deps, { link: row, user, person, mapped, payRate, matchKey, hash: linkedHash, eventTimestamp, now });
    return synced.status === "skipped" ? linked : synced;
  }

  // A Payroll ID the client copied into Connecteam (ADR-0011): when it finds
  // someone in EH on their first sync, they're a Pre-existing employee, linked
  // with no EH write, but only if another detail agrees with that record.
  // Kept for the lookup below when it found nobody, so EH isn't asked twice.
  let prefetched: EhEmployee | null | undefined;
  // Unlinked, then marked a new hire (#312): while the old record still has
  // their Payroll ID, a sync would write over it.
  if (unlinked) {
    const found = await deps.eh.getByExternalId(matchKey);
    if (found.outcome !== "ok") return ehRetry(found);
    prefetched = found.data;
    if (found.data && String(found.data.id) === unlinked.ehEmployeeId) {
      const keys = compareKeys(mapped.payload, found.data);
      return holdExisting(deps, {
        person,
        matches: [
          {
            ehEmployeeId: found.data.id,
            terminated: isTerminated(found.data),
            matched: keys.agree,
            differs: keys.differs,
            ...(keys.agree.length === 0 ? { byPayrollId: true as const } : {}),
          },
        ],
        storedEhEmployeeId: null,
        notes: [stillHasPayrollIdHint(unlinked.ehEmployeeId)],
        eventTimestamp,
        now: now(),
      });
    }
  }
  if (mapped.externalIdFromField && !hasSyncedBefore(link)) {
    const found = prefetched === undefined ? await deps.eh.getByExternalId(matchKey) : ({ outcome: "ok", data: prefetched } as const);
    if (found.outcome !== "ok") return ehRetry(found);
    prefetched = found.data;
    if (found.data) {
      const keys = compareKeys(mapped.payload, found.data);
      if (keys.agree.length > 0) {
        return makeLink(deps, {
          person,
          link,
          ehEmployeeId: String(found.data.id),
          externalId: matchKey,
          payload: mapped.payload,
          unmapped: mapped.issues.map((i) => i.ehField),
          smsfAbn: mapped.smsfAbn,
          differs: keys.differs,
          hash: linkedHash,
          eventTimestamp,
          now: now(),
        });
      }
      return holdExisting(deps, {
        person,
        matches: [
          { ehEmployeeId: found.data.id, terminated: isTerminated(found.data), matched: [], differs: keys.differs, byPayrollId: true },
        ],
        storedEhEmployeeId: link?.ehEmployeeId ?? null,
        eventTimestamp,
        now: now(),
      });
    }
  }

  let ehEmployeeId = link?.ehEmployeeId ?? undefined;
  let decision: SyncDecision;
  // Set once EH accepts a write under the key: stored if they have none yet.
  let keyToStore: string | null = null;

  // Re-map against EH's current record (issue #102): a pay-run value EH
  // already holds counts as set, and a `defaults` value it holds is left off
  // the write, so one set by hand in EH survives. The upsert reuses this
  // lookup, so it costs no extra call. The hash above stays EH-independent.
  let current: EhEmployee | null | undefined;
  if (mapped.issues.length === 0) {
    if (prefetched !== undefined) current = prefetched;
    else {
      const found = await deps.eh.getByExternalId(matchKey);
      if (found.outcome !== "ok") return ehRetry(found);
      current = found.data;
    }
    mapped = applyFieldMap(user as unknown as MappingUser, deps.fieldMap, { payRate, ehRecord: current });
  }

  if (mapped.issues.length > 0) {
    // The payload never leaves the Worker - the employee must fix it first.
    decision = decide({ mappingIssues: mapped.issues });
  } else if (mapped.payRunIssues.length > 0 && mapped.payRunBlocking) {
    // The pay-run LOCATION axis (defaults.paySchedule/primaryLocation/
    // primaryPayCategory) is unresolved - a field-map misconfiguration, not a
    // per-employee gap. EH 400s a partial set, so nothing is sent; the reasons
    // go to the admin channel as one follow-up instead.
    decision = decide({ payRunUnresolved: mapped.payRunIssues, followUps: mapped.followUps });
  } else {
    // Either the pay-run set is fully resolved, or the only gap is the
    // per-employee RATE axis (no classification picked yet / no Connecteam pay
    // rate on file) - a data gap for this one person, not a config bug. Create
    // or update their EH record now regardless (without pay-run keys, same as a
    // client who never configured a rate axis at all) and surface the gap as a
    // follow-up rather than leaving them absent from EH until someone gets to
    // it - safety net for a skipped admin field or a renamed award template.
    const followUps = [...mapped.payRunIssues, ...mapped.followUps];

    // About to create: no EH record carries this Payroll ID. Run the
    // Pre-create check first (ADR-0010) unless the admin already confirmed
    // them as "New hire, not this person" (a pending link with no EH id).
    // Someone flagged in the link stage and left undecided is held whatever the
    // check finds (#264), until they're decided on or in EH through the sync.
    const confirmedNewHire = current === null && pending?.ehEmployeeId === null;
    // Read again, for one marked since this job started.
    const undecided =
      current === null && pending === null && !inEhThroughSync(link) && (markedUndecided || (await deps.store.isUndecided(ctUserId)));
    if (current === null && !confirmedNewHire) {
      const check = await runPreCreateCheck(deps.eh, mapped.payload);
      if (check.outcome !== "ok") return ehRetry(check);
      if (check.data.length > 0 || undecided) {
        return holdExisting(deps, {
          person,
          matches: check.data,
          undecided,
          // Normally none. One we stored whose record EH no longer finds by
          // Payroll ID (relabelled or deleted there) is kept, not wiped.
          storedEhEmployeeId: link?.ehEmployeeId ?? null,
          notes: payrollIdNotes(user as unknown as MappingUser, deps.fieldMap, mapped, matchKey, check.data),
          eventTimestamp,
          now: now(),
        });
      }
    }

    // Match order: stored link -> externalId (both handled by upsertByExternalId).
    // A create goes out with EH's own merge off (`matchType=None`).
    const step = await writeAndDecide(deps, {
      matchKey,
      payload: mapped.payload,
      ehRecord: current,
      followUps,
      payRunDefaultsComplete: mapped.payRunDefaultsComplete,
      // A merge the write landed on is a collision, not a sync.
      onAccepted: (writtenId) => collisionOutcome(deps, person, writtenId, now),
    });
    if ("outcome" in step) return step.outcome;
    decision = step.decision;
    if (step.ehEmployeeId !== undefined) {
      ehEmployeeId = step.ehEmployeeId;
      keyToStore = matchKey;
      // Before their row is saved: until then it can't hold an EH employee again.
      if (unlinked) await deps.store.clearUnlinked(ctUserId);
    }
  }

  return settle(deps, { link, user, person, hash, decision, ehEmployeeId, keyToStore, eventTimestamp, now });
}

/** Their Link list answer, unless it's from before they were unlinked (#312): one left by an unlink cut off partway says nothing now. */
function decidedSince(pending: PendingLink | null, unlinked: Unlinked | null): PendingLink | null {
  return pending && unlinked && pending.confirmedAt < unlinked.at ? null : pending;
}

/** What a sync carries from the start of its job to {@link settle}. */
interface SyncContext {
  link: EmployeeLink | null;
  user: { customFields: Parameters<typeof directManagerUserId>[0] };
  person: PersonRef;
  hash: string;
  eventTimestamp: number;
  now: () => number;
}

/** One write to EH, and what {@link decide} needs to judge it. */
interface WriteRequest {
  matchKey: string;
  payload: Record<string, PayloadValue>;
  ehRecord: EhEmployee | null | undefined;
  followUps: string[];
  payRunDefaultsComplete: boolean;
}

/** `outcome` ends the sync now; otherwise `ehEmployeeId` is set only when EH accepted the write. */
type WriteStep = { outcome: SyncJobOutcome } | { decision: SyncDecision; ehEmployeeId: string | undefined };

/**
 * Write a payload to EH, read back what was sent, and decide: the step a full
 * sync and a Linked employee's changed-units sync share. `onAccepted` runs
 * once EH accepts the write, before the read-back: an outcome it returns ends
 * the sync. `ehEmployeeId` is set only when EH accepted the write. The
 * re-map against EH's record (#102) stays with each caller: the full sync
 * needs it before its own checks, a Linked employee only for a changed
 * pay-run unit.
 */
async function writeAndDecide(
  deps: SyncDeps,
  request: WriteRequest & { onAccepted?: (ehEmployeeId: string) => Promise<SyncJobOutcome | null> },
): Promise<WriteStep> {
  const result = await deps.eh.upsertByExternalId(request.matchKey, request.payload, request.ehRecord);
  // A validation failure isn't retried: it's the employee's to fix (decide below).
  if (result.outcome === "retryable" || result.outcome === "client_error") return { outcome: ehRetry(result) };

  let ehEmployeeId: string | undefined;
  let readBack: ReadBackResult | undefined;
  if (result.outcome === "ok") {
    ehEmployeeId = String(result.data.id);
    const stop = await request.onAccepted?.(ehEmployeeId);
    if (stop) return { outcome: stop };
    // Only what was sent is read back: EH is the source of truth for the rest.
    const written = await deps.eh.getByExternalId(request.matchKey);
    if (written.outcome === "ok" && written.data) {
      readBack = compareReadBack(request.payload, written.data as Record<string, unknown>, readBackFields(deps.fieldMap));
    }
  }
  const decision = decide({
    write: result,
    followUps: request.followUps,
    payRunDefaultsComplete: request.payRunDefaultsComplete,
    ...(readBack ? { readBack } : {}),
  });
  return { decision, ehEmployeeId };
}

/**
 * {@link writeAndDecide} for a payload that changes a Linked employee's
 * address (ADR-0009). EH answers 200 but blanks the address when it doesn't
 * know the suburb, so the old one is put back here. It's only in this job's
 * memory, so from the write until EH is seen to hold an address nothing may
 * end the job early, and a marker tells the next job if it died (ADR-0007).
 * The caller took `hold` before it read `ehRecord`; this ends it.
 */
async function writeAddressAndDecide(
  deps: SyncDeps,
  ctUserId: number,
  hold: AddressWrite,
  request: WriteRequest,
): Promise<WriteStep> {
  const { matchKey, payload, ehRecord } = request;
  const old = heldAddress(ehRecord ?? null);

  const result = await throwAsRetryable(() => deps.eh.upsertByExternalId(matchKey, payload, ehRecord));
  // Rejected: EH wrote nothing.
  if (result.outcome === "validation" || result.outcome === "client_error") {
    await hold.end();
    if (result.outcome === "client_error") return { outcome: ehRetry(result) };
    return { decision: decide({ write: result }), ehEmployeeId: undefined };
  }

  // Read even when the write failed: EH may have applied it all the same.
  const read = await throwAsRetryable(() => deps.eh.getByExternalId(matchKey));
  const record = read.outcome === "ok" ? read.data : null;
  const addressBlanked = record !== null && isAddressBlanked({ ...old, ...payload }, record);
  // Unread, it may be blank: the old one goes back, and the retry sends the new one again.
  let addressHeld = record !== null && !addressBlanked;
  if (old && ehRecord && !addressHeld) {
    addressHeld = await restoreAddress(deps.eh, matchKey, old, ehRecord, deps.sleep ?? wait);
    logEvent({ evt: addressHeld ? "address_put_back" : "address_not_put_back", ctUserId });
  }
  // With no old address there was nothing to lose. Otherwise a write that
  // failed can still land late, so the next job looks again.
  if (!old || (addressHeld && result.outcome === "ok")) await hold.end();
  else await hold.leaveUnsettled();
  if (result.outcome !== "ok") return { outcome: ehRetry(result) };
  if (!record) return { outcome: { status: "retry", reason: "employment hero: address could not be read back" } };
  if (old && !addressHeld) return { outcome: { status: "retry", reason: "employment hero: address could not be put back" } };

  const decision = decide({
    write: result,
    followUps: request.followUps,
    payRunDefaultsComplete: request.payRunDefaultsComplete,
    addressBlanked,
    readBack: compareReadBack(payload, record, readBackFields(deps.fieldMap)),
  });
  return { decision, ehEmployeeId: String(result.data.id) };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function addressWriteRunning(): SyncJobOutcome {
  return { status: "retry", reason: "another job is writing this employee's address" };
}

/**
 * An earlier job that didn't see EH hold an address again left its marker
 * (ADR-0007). If EH's address is blank the old one is gone, so the admin is
 * told to enter it by hand. Null when the sync can go on.
 */
async function checkInterruptedAddressWrite(
  deps: SyncDeps,
  link: EmployeeLink,
  now: () => number,
): Promise<SyncJobOutcome | null> {
  const { ctUserId } = link;
  const marker = await readAddressMarker(deps.store, ctUserId);
  if (marker === 0) return null;
  if (isAddressWriteRunning(marker, now())) return addressWriteRunning();
  const found = await deps.eh.getByExternalId(link.externalId ?? String(ctUserId));
  if (found.outcome !== "ok") return ehRetry(found);
  // Still the same marker: no other job has the address blank just now. One
  // must clear it first to write.
  if ((await readAddressMarker(deps.store, ctUserId)) !== marker) return addressWriteRunning();
  if (found.data && hasNoAddress(found.data) && !(await postAddressLost(deps, ctUserId, marker, now()))) {
    return sendFailed("address_lost");
  }
  await clearAddressMarker(deps.store, ctUserId, marker);
  return null;
}

/** Tell the admin an address may be gone from EH, once per interrupted write (`marker`). False only when the send failed. */
async function postAddressLost(
  deps: Pick<SyncDeps, "ct" | "store" | "adminChannelId">,
  ctUserId: number,
  marker: number,
  now: number,
): Promise<boolean> {
  const key = await noticeKey("address_lost", ctUserId, [String(marker)]);
  if (!(await shouldPostNotice(deps.store, key, "forever", now))) return true;
  const person = await bestEffortPerson(deps, ctUserId);
  return sendClaimed(deps.store, key, ctUserId, "address_lost", () =>
    deps.ct.sendChannelMessage(deps.adminChannelId, addressLostMessage(person)),
  );
}

/**
 * The collision backstop, run once EH accepts a full sync's write: the EH
 * employee written is already linked to someone else. Null when it isn't.
 */
async function collisionOutcome(
  deps: SyncDeps,
  person: PersonRef,
  writtenId: string,
  now: () => number,
): Promise<SyncJobOutcome | null> {
  const { ctUserId } = person;
  // Backstop (ADR-0010): creates now go out with `matchType=None` after the
  // Pre-create check, but EH's unstructured endpoint used to match/merge by
  // TFN - a write for a brand-new externalId could land on and silently
  // overwrite an EXISTING employee (even relabelling its externalId). The
  // read-back after it can't catch this: EH relabels the merged record's
  // externalId too, so a read-back-by-externalId finds exactly what we just
  // sent. Check employee_map instead.
  const collidingCtUserId = await deps.store.findByEhEmployeeId(writtenId);
  if (collidingCtUserId !== null && collidingCtUserId !== ctUserId) {
    const key = await noticeKey("collision", ctUserId, [writtenId]);
    if (await shouldPostNotice(deps.store, key, SYSTEM_ALERT_NOTICE_DEDUPE_MS, now())) {
      const text = collisionAlertMessage(writtenId, person, collidingCtUserId);
      const sent = await sendClaimed(deps.store, key, ctUserId, "collision", () =>
        deps.ct.sendChannelMessage(deps.adminChannelId, text),
      );
      // Before the audit row, so the retry doesn't write a second one.
      if (!sent) return sendFailed("collision");
    }
    await deps.store.appendSyncLog({
      ctUserId,
      at: now(),
      outcome: "collision",
      detail: `collision: EH employee ${writtenId} already linked to Connecteam user ${collidingCtUserId}`,
    });
    // Deliberately not saved as a link and the failure cycle is left
    // untouched - this isn't a normal sync outcome for this person, it's
    // two people's records needing a human to untangle them in EH.
    return {
      status: "collision",
      reason: `EH employee ${writtenId} already linked to Connecteam user ${collidingCtUserId}`,
    };
  }
  return null;
}

/**
 * The end of every sync that reached a decision: send its messages, move the
 * failure cycle, and record the outcome. Each send is claimed first and
 * checked (ADR-0007, #89), so a retry re-runs this safely.
 */
async function settle(
  deps: SyncDeps,
  settling: SyncContext & {
    decision: SyncDecision;
    ehEmployeeId: string | undefined;
    keyToStore: string | null;
  },
): Promise<SyncJobOutcome> {
  const { link, user, person, hash, decision, ehEmployeeId, keyToStore, eventTimestamp, now } = settling;
  const { ctUserId } = person;
  if (decision.kind === "retry") return { status: "retry", reason: decision.detail };

  let managerNotified = false;
  let noticeSuppressed = false;
  if (decision.kind === "correction") {
    // Retry-safety: a queue redelivery of this exact job (a crash after the DM
    // went out but before the ack, or a retry after a failed send) must not
    // re-bump the failure-cycle count or re-message anyone who already got it.
    // Key on the mapped-payload hash rather than the decision's reasons, so a
    // genuine subsequent edit - which always changes the hash - still gets its
    // own Correction message. The employee and the Direct manager each have
    // their own claim, so a failed manager DM can be retried without DMing the
    // employee twice (issue #89).
    // A Correction too long for one message goes as numbered parts, each with
    // its own claim (the first keeps the single-message key), so a retry after
    // a failed later part sends only what's missing.
    const parts = correctionMessages(decision.fields, deps.fieldMap.messages.profilePath, deps.fieldMap.messages.automatedNote);
    let sentPart = false;
    for (const [i, text] of parts.entries()) {
      const key = await noticeKey("correction", ctUserId, i === 0 ? [hash] : [hash, `part ${i + 1}`]);
      if (!(await shouldPostNotice(deps.store, key, CORRECTION_NOTICE_DEDUPE_MS, now()))) continue;
      const sent = await sendClaimed(deps.store, key, ctUserId, "correction", () => deps.ct.sendDirectMessage(ctUserId, text));
      if (!sent) return sendFailed("correction");
      sentPart = true;
    }
    let escalate: boolean;
    if (sentPart) {
      // Bumped only once the employee has the message, so a failed send leaves
      // nothing to undo. The cycle count is saved before the manager DM, so a
      // retry of a failed manager DM reads it back below.
      const cycle = await advanceCycle(deps.store, ctUserId, decision);
      escalate = cycle.action === "correction" && cycle.notifyManager;
    } else {
      noticeSuppressed = true;
      escalate = (await deps.store.getFailureCount(ctUserId)) >= MANAGER_ESCALATION_CYCLE;
    }

    const managerId = escalate ? directManagerUserId(user.customFields) : null;
    if (managerId !== null) {
      const managerKey = await noticeKey("manager_escalation", ctUserId, [hash]);
      if (await shouldPostNotice(deps.store, managerKey, CORRECTION_NOTICE_DEDUPE_MS, now())) {
        const sent = await sendClaimed(deps.store, managerKey, ctUserId, "manager_escalation", () =>
          deps.ct.sendDirectMessage(managerId, managerEscalationMessage(decision.fields, person, deps.fieldMap.messages.automatedNote)),
        );
        if (!sent) return sendFailed("manager_escalation");
        managerNotified = true;
      }
    }
  } else {
    // The success messages (#71) go out BEFORE advanceCycle resets the cycle,
    // so a failed send retries with the cycle still open and picks the same
    // wording. One claim per recipient covers both wordings: after a reset, a
    // retry would choose the other one, and its own key would let it send twice.
    // The employee and the admin channel each have their own claim, so a failed
    // admin send can be retried without DMing the employee twice.
    const { employeeSuccess, adminSuccess } = deps.fieldMap.messages;
    const success = employeeSuccess || adminSuccess ? await successKind(link, deps.store) : null;
    if (success && employeeSuccess) {
      const key = await noticeKey("employee_success", ctUserId, [hash]);
      if (await shouldPostNotice(deps.store, key, CORRECTION_NOTICE_DEDUPE_MS, now())) {
        const sent = await sendClaimed(deps.store, key, ctUserId, "employee_success", () =>
          deps.ct.sendDirectMessage(ctUserId, employeeSuccessText(success, deps.fieldMap.messages.automatedNote)),
        );
        if (!sent) return sendFailed("employee_success");
      }
    }
    // A follow-up posts its own notice to the channel below, which already
    // says the sync completed, so the ✅ is only for a clean sync.
    if (success && adminSuccess && decision.kind === "ok") {
      // In a burst a first sync's ✅ rolls up into the Bulk summary (#199). A
      // fixed Correction names what was fixed and comes one at a time, so it's
      // always sent and never counted. Counted before the claim, as for a Link notice.
      const at = now();
      const firstSync = success.kind === "first";
      const rollUp = firstSync && (await inBurst(deps.store, "admin_success", at));
      const key = await noticeKey("admin_success", ctUserId, [hash]);
      const posted = await postOrRollUp(deps.store, {
        kind: "admin_success",
        ctUserId,
        key,
        windowMs: CORRECTION_NOTICE_DEDUPE_MS,
        now: at,
        rollUp,
        counted: firstSync,
        send: () => deps.ct.sendChannelMessage(deps.adminChannelId, adminSuccessText(success, person)),
      });
      if (!posted) return sendFailed("admin_success");
    }
    await advanceCycle(deps.store, ctUserId, decision);
    if (decision.kind === "follow_up") {
      // The record synced (safe defaults); a payroll admin still has to finish it
      // by hand in EH. While that stays undone, every later profile edit lands
      // here again with the same reason - post it once per window, not per edit.
      const key = await noticeKey("follow_up", ctUserId, decision.reasons);
      if (await shouldPostNotice(deps.store, key, FOLLOW_UP_NOTICE_DEDUPE_MS, now())) {
        const sent = await sendClaimed(deps.store, key, ctUserId, "follow_up", () =>
          deps.ct.sendChannelMessage(deps.adminChannelId, followUpNoticeMessage(decision.reasons, person)),
        );
        // The cycle reset above is idempotent, so the retry may repeat it.
        if (!sent) return sendFailed("follow_up");
      } else {
        noticeSuppressed = true;
      }
    }
  }

  // Store the hash on every terminal outcome so an identical re-delivery is
  // skipped above. A genuine later edit changes the mapped payload -> new hash
  // -> it is processed again. `lastOutcome` is what the daily recheck pass
  // (#43) uses to find every employee stuck on a Manual-follow-up without
  // scanning sync_log.
  const outcome = outcomeLabel(decision);
  await deps.store.saveEmployeeLink({
    ctUserId,
    ehEmployeeId: ehEmployeeId ?? null,
    lastSyncedTs: eventTimestamp,
    lastPayloadHash: hash,
    lastOutcome: outcome,
    externalId: keyToStore,
  });
  await deps.store.appendSyncLog({
    ctUserId,
    at: now(),
    outcome,
    detail: auditDetail(decision),
  });

  return {
    status: decision.kind === "ok" ? "synced" : decision.kind,
    reason: auditDetail(decision),
    ...(ehEmployeeId ? { ehEmployeeId } : {}),
    managerNotified,
    ...(noticeSuppressed ? { noticeSuppressed: true } : {}),
  };
}

/**
 * What a hold's notice adds for a client whose Payroll IDs come from a
 * Connecteam field (ADR-0011): a copied ID that EH was asked for and found
 * nobody by may be a typo; a blank one, where a match already has a Payroll
 * ID, should be filled in. A stored key looked up instead gets neither.
 */
function payrollIdNotes(
  user: MappingUser,
  map: FieldMap,
  mapped: Pick<MappingResult, "externalId" | "externalIdFromField">,
  matchKey: string,
  matches: readonly ExistingMatch[],
): string[] {
  const from = map.identity.externalIdFrom;
  if (from === "userId" || matchKey !== mapped.externalId) return [];
  if (mapped.externalIdFromField) return [PAYROLL_ID_TYPO_HINT];
  if (!matches.some((m) => m.hasPayrollId)) return [];
  // The profile's name is the current one; the stored one covers a blank field Connecteam leaves off the profile.
  const live = user.customFields.find((f) => f.customFieldId === from.customFieldId)?.name.trim();
  return [copyPayrollIdHint(live || from.name || "their Payroll ID field")];
}

/**
 * A Held employee (ADR-0010): write nothing to EH, post one claimed
 * Existing-match notice to the admin channel (nothing to the employee), then
 * record `existing_match` with no EH id. The notice goes before the rows, as
 * the collision path does, so a retry after a failed send re-runs the check
 * and finds its claims: a re-run of the same job never posts it twice. A part
 * already sent keeps its claim; only a failed one is released.
 *
 * No payload hash is stored, unlike other outcomes: once the admin resolves
 * the hold, the same profile must run again (the daily recheck re-enqueues it,
 * ADR-0010), not be skipped as "identical to the last processed state". A
 * redelivery of this same job is still skipped by the stale-event guard.
 */
async function holdExisting(
  deps: SyncDeps,
  held: {
    person: PersonRef;
    matches: readonly ExistingMatch[];
    /** Left undecided in the link stage (#264), so held even with no matches. */
    undecided?: boolean;
    storedEhEmployeeId: string | null;
    /** Extra lines for the notice, before "To fix". */
    notes?: readonly string[];
    eventTimestamp: number;
    now: number;
  },
): Promise<SyncJobOutcome> {
  const { person, matches } = held;
  const { ctUserId } = person;
  const detail = existingMatchDetail(matches, held.undecided);
  // Keyed by what the notice says (candidates, keys and any Payroll ID hint),
  // not the payload hash: a later profile edit that changes none of that
  // doesn't repost it within the window, nor does the daily recheck's re-run
  // (#155). The digest is the reminder (#143 item 5). A hold with no hint keeps the key it had before hints.
  // In a burst (#193) each part is still claimed, so a re-run skips it, but
  // not sent: the person is recorded for the Bulk summary instead. Counted
  // before any claim, so a failed count leaves nothing claimed. A notice whose
  // earlier part already went out (a retry after a later part failed) is
  // finished one by one, so the admin never gets half of it.
  const shown = [detail, ...(held.notes ?? [])];
  let rollUp = await inBurst(deps.store, "existing_match", held.now);
  const claimed: string[] = [];
  for (const [i, text] of existingMatchMessages(person, matches, held.notes, held.undecided).entries()) {
    const key = await noticeKey("existing_match", ctUserId, i === 0 ? shown : [...shown, `part ${i + 1}`]);
    if (!(await shouldPostNotice(deps.store, key, HELD_NOTICE_DEDUPE_MS, held.now))) {
      rollUp = false;
      continue;
    }
    claimed.push(key);
    if (rollUp) continue;
    const sent = await sendClaimed(deps.store, key, ctUserId, "existing_match", () =>
      deps.ct.sendChannelMessage(deps.adminChannelId, text),
    );
    if (!sent) return sendFailed("existing_match");
  }
  if (claimed.length > 0) await recordRollup(deps.store, "existing_match", ctUserId, held.now, rollUp, claimed);
  await deps.store.saveEmployeeLink({
    ctUserId,
    ehEmployeeId: held.storedEhEmployeeId,
    lastSyncedTs: held.eventTimestamp,
    lastPayloadHash: null,
    lastOutcome: "existing_match",
  });
  await deps.store.appendSyncLog({ ctUserId, at: held.now, outcome: "existing_match", detail });
  return { status: "held", reason: detail };
}

/** What a confirmed link (or a link by a copied External ID) is made from. */
interface LinkAttempt {
  person: PersonRef;
  link: EmployeeLink | null;
  ehEmployeeId: string;
  externalId: string;
  payload: Record<string, unknown>;
  /** EH fields with a mapping issue: baselined as unmapped, so a later fix is sent. */
  unmapped: readonly string[];
  /** Their self-managed super fund's ABN, for the Baseline's fingerprint only. */
  smsfAbn: MappingResult["smsfAbn"];
  /** Units held back for now ({@link heldUnits}): the Link notice doesn't name them as sent. */
  held?: readonly string[];
  /** Keys that disagree with the EH record, named in the Link notice (a link by a copied External ID). */
  differs?: readonly MatchKey[];
  /**
   * The Baseline taken when the pair was confirmed in the link stage
   * (#230), or null for a pair confirmed before it was stored: then the
   * Baseline is taken now, as before.
   */
  confirmed?: Baseline | null;
  /** When the pair was confirmed in the link stage: a re-confirmed pair gets its own Link notice. Absent for a link by a copied External ID. */
  confirmedAt?: number;
  /**
   * **Link and replace External ID** (#226): the EH External ID the admin
   * saw when they chose it. Null or absent: a different one blocks.
   */
  externalIdToReplace?: string | null;
  hash: string;
  eventTimestamp: number;
  now: number;
}

/**
 * Make a link (ADR-0009, #150): a confirmed pair's, once it's their turn, or
 * one by a copied Payroll ID (ADR-0011). Set the Payroll ID on the chosen EH
 * employee and nothing else, then record them as
 * a Linked employee with their first Baseline. The link counts as their first
 * sync. Its one message is the Link notice: no Success message, no Admin
 * success notice, nothing to the employee.
 *
 * Every step is safe to re-run (ADR-0007):
 *   - the EH employee is re-checked first, so once a retry finds this Payroll
 *     ID already on it, it skips the write;
 *   - the Link notice is claimed before it goes out, and sent before the rows,
 *     so a crash after it doesn't post it twice;
 *   - the `employee_map` row, `linked_at`, Baseline and the `pending_link`
 *     delete are one D1 batch, so no re-run can find the person synced but
 *     not linked (which would send them a full sync).
 *
 * A link that can't be made writes nothing to EH and posts a Can't-link
 * alert (claimed the same way, and rolled up in a burst). The pending link
 * stays, for the admin to fix in the link stage.
 */
async function makeLink(
  deps: SyncDeps,
  linking: LinkAttempt,
): Promise<SyncJobOutcome> {
  const { person, ehEmployeeId, externalId } = linking;
  const { ctUserId } = person;
  // Before any write, so a missing key can't leave a link without a Baseline.
  const now = await takeBaseline(linking.payload, deps.fieldMap, deps.baselineKey, linking.unmapped, linking.smsfAbn);

  const other = await deps.store.findByEhEmployeeId(ehEmployeeId);
  if (other !== null && other !== ctUserId) {
    return linkBlocked(deps, linking, { kind: "linked_in_sync", otherCtUserId: other });
  }

  const byPayrollId = await deps.eh.getByExternalId(externalId);
  if (byPayrollId.outcome !== "ok") return ehRetry(byPayrollId);
  if (byPayrollId.data && String(byPayrollId.data.id) !== ehEmployeeId) {
    return linkBlocked(deps, linking, { kind: "external_id_elsewhere", ehEmployeeId: String(byPayrollId.data.id) });
  }

  // When the EH employee already carries this Payroll ID (a retry after the
  // write, or set by hand), they're already synced: nothing to write. A
  // marker set after our own write tells the two apart for the Link notice.
  const wroteKey = linkPutKey(ctUserId, ehEmployeeId);
  const replacedKey = linkReplacedKey(ctUserId, ehEmployeeId);
  if (!byPayrollId.data) {
    const target = await deps.eh.getEmployee(ehEmployeeId);
    if (target.outcome !== "ok") return ehRetry(target);
    if (!target.data) return linkBlocked(deps, linking, { kind: "not_found" });
    const theirs = String(target.data.externalId ?? "").trim();
    // A different External ID blocks, unless the admin chose to replace it
    // and it's still safe to (#226): EH holds what they saw, and a
    // Pre-create check key agrees, so it's the same person.
    const replacing = theirs !== "" && theirs !== externalId;
    if (replacing) {
      if (linking.externalIdToReplace == null) return linkBlocked(deps, linking, { kind: "different_external_id" });
      if (theirs !== linking.externalIdToReplace) return linkBlocked(deps, linking, { kind: "replace_changed" });
      if (compareKeys(linking.payload as EhEmployeePayload, target.data).agree.length === 0) {
        return linkBlocked(deps, linking, { kind: "replace_unconfirmed" });
      }
    }

    if (!theirs || replacing) {
      // Marked before the write: EH may apply it and the response still be
      // lost, and the retry then finds the Payroll ID already there. The
      // marker is what tells its Link notice the sync wrote it (or replaced it).
      const marks = replacing ? [wroteKey, replacedKey] : [wroteKey];
      for (const key of marks) await deps.store.setMarker(key, linking.now);
      const put = await deps.eh.setExternalId(ehEmployeeId, externalId);
      // A rejection won't change on a retry, so it goes to the admin now. EH
      // wrote nothing, so the markers are cleared: a later link (say, after a
      // fix by hand) doesn't claim a write it never made.
      if (put.outcome === "validation") {
        for (const key of marks) await deps.store.setMarker(key, 0);
        return linkBlocked(deps, linking, { kind: "external_id_rejected" });
      }
      if (put.outcome !== "ok") return ehRetry(put);
    }
  }
  const meta = await deps.store.readMeta([wroteKey, replacedKey]);
  const weSetIt = (meta[wroteKey] ?? 0) > 0;
  const replaced = (meta[replacedKey] ?? 0) > 0;

  // EH is asked about super the stored Baseline can't decide on (#266) before
  // the Link notice, so the notice names it when it's sent. The Baseline is
  // stored as it was: the changed-units sync asks again just before it writes.
  let confirmed = linking.confirmed ?? null;
  const baseline = confirmed ?? now;
  if (confirmed) {
    const asked = await askEhAboutSuper(deps, confirmed, now, linking.payload, ehEmployeeId);
    if (asked.outcome !== "ok") return ehRetry(asked);
    if (asked.data === "no_fund") confirmed = withSuperBlank(confirmed);
  }
  // What the changed-units sync right after the link sends (#230), named in
  // the Link notice: changed since confirmation, less units new to the
  // Baseline, cleared ones, held ones and ones with a mapping issue (none sent).
  const toSend = confirmed ? unitsToSend(confirmed, now, linking.unmapped, linking.held) : [];

  // In a burst a plain notice rolls up into the Bulk summary (#193). One
  // naming details that differ asks the admin to check them, so it's sent.
  // Counted before the claim, so a failed count leaves nothing claimed.
  const rollUp = !linking.differs?.length && (await inBurst(deps.store, "link", linking.now));
  // Keyed by the confirmation too, so a pair undone and confirmed again
  // inside the de-dup window still gets its notice.
  const key = await noticeKey("link", ctUserId, withConfirmation([ehEmployeeId], linking.confirmedAt));
  const posted = await postOrRollUp(deps.store, {
    kind: "link",
    ctUserId,
    key,
    windowMs: CORRECTION_NOTICE_DEDUPE_MS,
    now: linking.now,
    rollUp,
    send: () =>
      deps.ct.sendChannelMessage(
        deps.adminChannelId,
        linkNoticeMessage(
          person,
          ehEmployeeId,
          weSetIt,
          linking.differs,
          toSend.map(unitLabel),
          replaced ? { withUserId: matchesByUserId(externalId, ctUserId) } : undefined,
        ),
      ),
  });
  if (!posted) return sendFailed("link");

  await deps.store.completeLink(
    {
      ctUserId,
      ehEmployeeId,
      lastSyncedTs: linking.eventTimestamp,
      lastPayloadHash: linking.hash,
      lastOutcome: "ok",
      externalId,
      // With a Baseline from confirmation the changed-units sync follows, and
      // stores the hash and event time itself: either stored now would stop
      // its retry (as identical, or as stale) before it sent anything.
      ...(confirmed ? { lastPayloadHash: null, lastSyncedTs: null } : {}),
    },
    linking.now,
    baseline,
  );
  if ((linking.link?.failureCycleCount ?? 0) > 0) await deps.store.setFailureCount(ctUserId, 0);
  // Unit names only, as every audit row (ADR-0001). The sync's own row follows.
  const linkedDetail = replaced ? LINKED_REPLACED_DETAIL : LINKED_DETAIL;
  const detail = toSend.length > 0 ? `${replaced ? "linked: External ID replaced" : "linked: Payroll ID"}, then sending ${toSend.join(", ")}` : linkedDetail;
  await deps.store.appendSyncLog({ ctUserId, at: linking.now, outcome: "ok", detail });
  return { status: "synced", reason: detail, ehEmployeeId };
}

/** The unit each mapping follow-up is about. One not listed here is always posted. */
const FOLLOW_UP_UNIT: Record<string, GroupUnit> = {
  [FOLLOW_UP.nonResident]: UNIT.taxDeclaration,
  [FOLLOW_UP.smsfSuper]: UNIT.super,
  [FOLLOW_UP.internationalAddress]: UNIT.residentialAddress,
};

/**
 * A Linked employee's sync (ADR-0009, #151): send EH only the units that
 * differ from their Baseline, never the whole profile.
 */
async function syncChangedUnits(
  deps: SyncDeps,
  sync: SyncContext & {
    link: EmployeeLink;
    mapped: MappingResult;
    payRate: PayRate | null | undefined;
    matchKey: string;
  },
): Promise<SyncJobOutcome> {
  const { link, mapped } = sync;
  const { ctUserId } = link;
  let { baseline } = link;
  // Nothing sent to EH: store the hash so the next identical delivery stops
  // at the hash check. The outcome is saved as it was (the store would clear
  // one it isn't given), so an open follow-up stays open for the recheck.
  const skip = async (reason: string): Promise<SyncJobOutcome> => {
    await deps.store.saveEmployeeLink({
      ctUserId,
      ehEmployeeId: link.ehEmployeeId,
      lastSyncedTs: sync.eventTimestamp,
      lastPayloadHash: sync.hash,
      lastOutcome: link.lastOutcome ?? null,
    });
    return { status: "skipped", reason };
  };
  // No readable Baseline (a bad stored value): re-baseline from the pack as
  // it is now and send nothing, as for a lost key (ADR-0009). A full sync
  // would overwrite EH. Edits not yet pushed are absorbed into it.
  const rebaseline = async (reason: string): Promise<SyncJobOutcome> => {
    const unmapped = mapped.issues.map((i) => i.ehField);
    await deps.store.saveBaseline(ctUserId, await takeBaseline(mapped.payload, deps.fieldMap, deps.baselineKey, unmapped, mapped.smsfAbn));
    return skip(reason);
  };
  if (!baseline) return rebaseline("Baseline unreadable: re-baselined, nothing sent");
  // A Baseline made with a different key (a rotated or lost BASELINE_KEY)
  // can't be compared, so it's re-baselined the same way. The admin hears
  // once per new key id, not once per Linked employee (#143 item 10).
  const keyId = await baselineKeyId(deps.baselineKey);
  if (baseline.keyId !== keyId) {
    const key = await noticeKey("baseline_key_changed", NO_EMPLOYEE, [keyId]);
    if (await shouldPostNotice(deps.store, key, "forever", sync.now())) {
      const sent = await sendClaimed(deps.store, key, ctUserId, "baseline_key_changed", () =>
        deps.ct.sendChannelMessage(deps.adminChannelId, baselineKeyChangedMessage()),
      );
      if (!sent) return sendFailed("baseline_key_changed");
    }
    return rebaseline(KEY_CHANGED_DETAIL);
  }
  // A Connecteam rate the sync can't map leaves no pay-run keys on the
  // payload. Marked as unmapped, its unit reads as changed (and back once the
  // rate is usable again). A field-map gap (`payRunBlocking`) isn't a change
  // to the rate, so it isn't marked: once fixed, a rate that differs is sent.
  // A Baseline with no pay-run fingerprint has nothing to differ from.
  const rateUnusable = mapped.payRunIssues.length > 0 && !mapped.payRunBlocking;
  const payRunUnmapped: PayRunKey[] = rateUnusable && baseline.units[UNIT.payRun] ? ["rate"] : [];
  const unmapped = [...mapped.issues.map((i) => i.ehField), ...payRunUnmapped];
  const current = await takeBaseline(mapped.payload, deps.fieldMap, deps.baselineKey, unmapped, mapped.smsfAbn);
  // Super filled in, and a Baseline from before #266 can't say whether that's
  // a change: sent only if EH holds no fund. Nothing is stored about that
  // until EH accepts the write, so a later job asks again: payroll may have
  // entered a fund since.
  const asked = await askEhAboutSuper(deps, baseline, current, mapped.payload, link.ehEmployeeId);
  if (asked.outcome !== "ok") return ehRetry(asked);
  if (asked.data === "holds_other") {
    const key = await noticeKey("super_not_sent", ctUserId, [sync.hash]);
    if (await shouldPostNotice(deps.store, key, FOLLOW_UP_NOTICE_DEDUPE_MS, sync.now())) {
      const sent = await sendClaimed(deps.store, key, ctUserId, "super_not_sent", () =>
        deps.ct.sendChannelMessage(deps.adminChannelId, superNotSentMessage(sync.person)),
      );
      if (!sent) return sendFailed("super_not_sent");
    }
  }
  // A self-managed super fund is never sent, so the admin is told of a new or
  // changed one. A Baseline that never recorded any can't say if it's new,
  // unless it held a fund with a USI: then they switched. Otherwise EH
  // decides, so one payroll already set up isn't announced.
  const smsfMoved = current.smsfFingerprint !== undefined && current.smsfFingerprint !== baseline.smsfFingerprint;
  let tellSmsf = smsfMoved && current.smsfFingerprint !== null;
  if (tellSmsf && baseline.smsfFingerprint === undefined && !baseline.filled?.[UNIT.super]?.length) {
    const funds = await superFundsOf(deps, link.ehEmployeeId);
    if (funds.outcome !== "ok") return ehRetry(funds);
    tellSmsf = funds.data.length === 0;
  }
  if (tellSmsf) {
    // Keyed by the event too, so going back to an earlier fund is told again.
    const key = await noticeKey("smsf_added", ctUserId, [current.smsfFingerprint!, String(sync.eventTimestamp)]);
    if (await shouldPostNotice(deps.store, key, FOLLOW_UP_NOTICE_DEDUPE_MS, sync.now())) {
      const sent = await sendClaimed(deps.store, key, ctUserId, "smsf_added", () =>
        deps.ct.sendChannelMessage(deps.adminChannelId, smsfAddedMessage(sync.person)),
      );
      if (!sent) return sendFailed("smsf_added");
    }
  }
  if (smsfMoved) {
    baseline = { ...baseline, smsfFingerprint: current.smsfFingerprint! };
    await deps.store.saveBaseline(ctUserId, baseline);
  }
  const changed = new Set(changedUnits(baseline, current));
  // A field blanked in Connecteam (or a group now partly blank) isn't sent:
  // nothing clears an EH field safely (#135), and a group goes whole or not
  // at all. The admin is told once, naming the rest of a partly blank group,
  // and those units' Baseline moves so a later edit doesn't tell them again.
  // It's informational: it doesn't change the outcome (#143 item 9).
  const cleared = clearedFields(baseline, current);
  const clearedUnits = Object.keys(cleared);
  if (clearedUnits.length > 0) {
    const fields = Object.values(cleared).flat();
    const heldBack = clearedUnits.flatMap((unit) => current.filled?.[unit] ?? []);
    const key = await noticeKey("cleared_field", ctUserId, [sync.hash, ...fields]);
    if (await shouldPostNotice(deps.store, key, FOLLOW_UP_NOTICE_DEDUPE_MS, sync.now())) {
      const sent = await sendClaimed(deps.store, key, ctUserId, "cleared_field", () =>
        deps.ct.sendChannelMessage(deps.adminChannelId, clearedFieldsMessage(fields, heldBack, sync.person)),
      );
      if (!sent) return sendFailed("cleared_field");
    }
  }
  // A unit added to the field map since the Baseline was taken is baselined
  // without being sent: its value may be older than what EH holds (ADR-0009).
  const fresh = newUnits(baseline, current).filter((unit) => unit !== UNIT.super || asked.data !== "no_fund");
  const absorbed = [...clearedUnits, ...fresh];
  // The Baseline the rest of this sync moves forward from.
  let movedBaseline = baseline;
  if (absorbed.length > 0) {
    movedBaseline = moveUnits(baseline, current, absorbed);
    await deps.store.saveBaseline(ctUserId, movedBaseline);
    for (const unit of absorbed) changed.delete(unit);
  }
  // An incomplete bank account or address waits, its Baseline as it was, so
  // the whole of it goes once it's filled in (#258). A cleared field was dealt with above.
  const waiting = heldUnits(mapped, deps.fieldMap).filter((unit) => changed.delete(unit));
  await notePartFilled(deps.store, ctUserId, waiting.length > 0, sync.now());
  if (changed.size === 0) {
    if (clearedUnits.length > 0) return skip(CLEARED_DETAIL);
    if (asked.data === "holds_other") return skip(SUPER_NOT_SENT_DETAIL);
    if (tellSmsf) return skip(SMSF_CHANGED_DETAIL);
    if (waiting.length > 0) return skip(HELD_DETAIL);
    // e.g. only a constant moved
    return skip(fresh.length > 0 ? NEW_UNITS_DETAIL : "no change since the link");
  }
  // A mapping issue counts only inside a unit that changed: that unit can't
  // be sent, so it's a Correction, as in a full sync.
  const issues = mapped.issues.filter((i) => changed.has(unitOf(i.ehField)));
  let decision: SyncDecision;
  let ehEmployeeId = link.ehEmployeeId ?? undefined;
  // The units the accepted write carried: only their fingerprints move.
  let sent = new Set<string>();
  if (issues.length > 0) {
    decision = decide({ mappingIssues: issues });
  } else {
    // A changed, usable pay-run set is re-mapped against EH's current record
    // (#102): a `defaults` value EH already holds is left off, so one set by
    // hand survives. An unusable rate sends nothing about pay, whatever EH
    // holds: the Connecteam rate didn't change to anything EH can take.
    const payRunIssues = changed.has(UNIT.payRun) && rateUnusable ? mapped.payRunIssues : [];
    let sending = mapped;
    let ehRecord: EhEmployee | null | undefined;
    const remapPayRun = changed.has(UNIT.payRun) && !rateUnusable;
    const sendsAddress = changed.has(UNIT.residentialAddress);
    const hold = sendsAddress ? await beginAddressWrite(deps.store, ctUserId, sync.now()) : null;
    if (sendsAddress && !hold) return addressWriteRunning();
    if (remapPayRun || sendsAddress) {
      const found = await throwAsRetryable(() => deps.eh.getByExternalId(sync.matchKey));
      if (found.outcome !== "ok") {
        await hold?.end();
        return ehRetry(found);
      }
      ehRecord = found.data;
    }
    if (remapPayRun) {
      sending = applyFieldMap(sync.user as unknown as MappingUser, deps.fieldMap, { payRate: sync.payRate, ehRecord });
    }
    // As with mapping issues, a follow-up counts only for a unit that changed.
    const followUps = sending.followUps.filter((f) => !(f in FOLLOW_UP_UNIT) || changed.has(FOLLOW_UP_UNIT[f]!));
    const payload = Object.fromEntries(Object.entries(sending.payload).filter(([key]) => changed.has(unitOf(key))));

    if (Object.keys(payload).length === 0) {
      // Only the unusable rate changed: nothing to write, the reasons go to the admin.
      decision = decide({ payRunUnresolved: payRunIssues, followUps });
    } else {
      const request: WriteRequest = {
        matchKey: sync.matchKey,
        payload,
        ehRecord,
        followUps: [...payRunIssues, ...followUps],
        payRunDefaultsComplete: sending.payRunDefaultsComplete,
      };
      const step = hold ? await writeAddressAndDecide(deps, ctUserId, hold, request) : await writeAndDecide(deps, request);
      if ("outcome" in step) return step.outcome;
      decision = step.decision;
      if (step.ehEmployeeId !== undefined) {
        ehEmployeeId = step.ehEmployeeId;
        // EH's fund is now the one this sync sent, so super is known: even
        // after a Correction, the employee's fix to it is a change to send.
        if (asked.data === "no_fund") {
          movedBaseline = withSuperBlank(movedBaseline);
          await deps.store.saveBaseline(ctUserId, movedBaseline);
        }
        // A unit counts as sent only if the write carried a key of it.
        sent = new Set(Object.keys(payload).map(unitOf));
      }
    }
  }

  const outcome = await settle(deps, {
    link,
    user: sync.user,
    person: sync.person,
    hash: sync.hash,
    decision,
    ehEmployeeId,
    keyToStore: null,
    eventTimestamp: sync.eventTimestamp,
    now: sync.now,
  });
  // EH accepted what was sent: those units' fingerprints move, once its
  // messages are out (a retry after a failed send must still see the change).
  // On a Correction they stay, so the next edit sends them again.
  if (outcome.status !== "retry" && decision.kind !== "correction" && sent.size > 0) {
    await deps.store.saveBaseline(ctUserId, moveUnits(movedBaseline, current, [...sent]));
  }
  return outcome;
}

/** The `skipped` reason when a Linked employee's edit only cleared fields (and maybe added new ones) (#152). */
export const CLEARED_DETAIL = "cleared in Connecteam: follow-up posted, nothing sent";

/** The `skipped` reason when a Linked employee's Baseline was made with another key (#152). */
export const KEY_CHANGED_DETAIL = "Baseline key changed: re-baselined, nothing sent";

/** The `skipped` reason when all a Linked employee's edit did was add or change a self-managed super fund. */
export const SMSF_CHANGED_DETAIL = "self-managed super fund added or changed: admin told, nothing sent";

/** The `skipped` reason when a Linked employee's super wasn't sent as EH already holds another fund (#266). */
export const SUPER_NOT_SENT_DETAIL = "super not sent: EH already holds a fund, admin told";

/** The `skipped` reason when all a Linked employee's edit changed was a bank account or address not filled in yet (#258). */
export const HELD_DETAIL = "bank account or address incomplete: held until it's filled in";

/** The `skipped` reason when a Linked employee's only change was units new to the field map (#152). */
export const NEW_UNITS_DETAIL = "new in the field map: baselined, nothing sent";

/**
 * The units a Linked employee's sync would send from `before` to `now`
 * (ADR-0009): changed ones, less those new to `before` (baselined, not sent),
 * those now cleared (a follow-up, not sent), those `held` for now and those
 * with a mapping issue (a Correction). The pay-run set is never new here once in `before`.
 */
function unitsToSend(before: Baseline, now: Baseline, unmapped: readonly string[], held: readonly string[] = []): string[] {
  const skipped = new Set([...newUnits(before, now), ...Object.keys(clearedFields(before, now)), ...unmapped.map(unitOf), ...held]);
  return changedUnits(before, now).filter((u) => !skipped.has(u));
}

/**
 * EH's say on super a Baseline from before #266 can't decide on
 * ({@link superUndecided}, ADR-0009). `no_fund`: there's nothing to overwrite,
 * so it's sent as a change. `holds_same`: EH already has this very fund (a
 * write whose response was lost, or entered by hand), so it's baselined, not
 * sent. `holds_other`: baselined, not sent, and the admin is told.
 * `not_asked`: the Baseline can say, and EH isn't read.
 */
async function askEhAboutSuper(
  deps: Pick<SyncDeps, "eh">,
  before: Baseline,
  now: Baseline,
  payload: Record<string, unknown>,
  ehEmployeeId: string | null,
): Promise<EhResult<"not_asked" | "no_fund" | "holds_same" | "holds_other">> {
  if (!superUndecided(before, now)) return { outcome: "ok", data: "not_asked" };
  const funds = await superFundsOf(deps, ehEmployeeId);
  if (funds.outcome !== "ok") return funds;
  if (funds.data.length === 0) return { outcome: "ok", data: "no_fund" };
  return { outcome: "ok", data: funds.data.some((f) => isSameFund(payload, f)) ? "holds_same" : "holds_other" };
}

/** The super funds EH holds for this employee. A link always records the EH employee: without one, guess nothing. */
async function superFundsOf(deps: Pick<SyncDeps, "eh">, ehEmployeeId: string | null): Promise<EhResult<EhSuperFund[]>> {
  if (ehEmployeeId === null) return { outcome: "retryable", status: null, detail: "no EH employee recorded to read super funds for" };
  return deps.eh.listSuperFunds(ehEmployeeId);
}

/** `before` with `units` taken from `now`, fingerprint and filled fields both. A unit now blank keeps an empty `filled` entry. */
function moveUnits(before: Baseline, now: Baseline, units: readonly string[]): Baseline {
  const fingerprints = { ...before.units };
  const filled = { ...before.filled };
  for (const unit of units) {
    if (now.units[unit] !== undefined) fingerprints[unit] = now.units[unit];
    else delete fingerprints[unit];
    filled[unit] = now.filled?.[unit] ?? [];
  }
  return { ...before, units: fingerprints, filled };
}

/** The `sync_log` detail of a link (#143 item 2). */
export const LINKED_DETAIL = "linked: Payroll ID only";
/** A link that replaced EH's External ID with the Payroll ID, as the admin chose (#226). */
export const LINKED_REPLACED_DETAIL = "linked: External ID replaced with the Payroll ID";

/**
 * A confirmed link that can't be made: nothing written to EH, one claimed
 * Can't-link alert (#227) a week, or a place in the Bulk summary in a burst
 * (ADR-0016), and a `collision` audit row (EH and Connecteam ids only).
 * Like a collision, no `employee_map` row is saved.
 */
async function linkBlocked(
  deps: SyncDeps,
  blocked: Pick<LinkAttempt, "person" | "ehEmployeeId" | "externalId" | "confirmed" | "confirmedAt" | "now">,
  block: LinkBlock,
): Promise<SyncJobOutcome> {
  const { ctUserId } = blocked.person;
  const detail = linkBlockedDetail(blocked.ehEmployeeId, block);
  // Once per person, EH employee and reason a week (#227): every edit re-runs
  // the link, and the weekly digest's Broken list is the reminder. Keyed by
  // the confirmation too, so a changed pair gets a fresh claim; the link
  // stage releases an unchanged one's on every save (clearLinkBlockedSql).
  const key = await noticeKey("link_blocked", ctUserId, withConfirmation([detail], blocked.confirmedAt));
  // In a burst it rolls up into the Bulk summary (ADR-0016). Counted before
  // the claim, so a failed count leaves nothing claimed.
  const rollUp = await inBurst(deps.store, "link_blocked", blocked.now);
  const posted = await postOrRollUp(deps.store, {
    kind: "link_blocked",
    ctUserId,
    key,
    windowMs: HELD_NOTICE_DEDUPE_MS,
    now: blocked.now,
    rollUp,
    send: () =>
      deps.ct.sendChannelMessage(
        deps.adminChannelId,
        linkBlockedMessage(blocked.person, blocked.ehEmployeeId, block, {
          pair: pairOf(blocked),
          withUserId: matchesByUserId(blocked.externalId, ctUserId),
        }),
      ),
  });
  if (!posted) return sendFailed("link_blocked");
  await deps.store.appendSyncLog({ ctUserId, at: blocked.now, outcome: "collision", detail });
  return { status: "collision", reason: detail };
}

/** A notice key's parts plus when the pair was confirmed, if it was: a pair confirmed again gets a fresh claim. */
function withConfirmation(parts: readonly string[], confirmedAt: number | undefined): string[] {
  return confirmedAt === undefined ? [...parts] : [...parts, String(confirmedAt)];
}

/** The pair a Can't-link alert is about (#227): none for a link by a copied External ID, which has no pending link. */
function pairOf(linking: Pick<LinkAttempt, "confirmed" | "confirmedAt">): LinkBlockContext["pair"] {
  if (linking.confirmedAt === undefined) return "none";
  return linking.confirmed ? "with_baseline" : "before_baseline";
}

/** True when the sync matches them by their CT User ID, not an External ID copied in Connecteam (ADR-0011). */
function matchesByUserId(externalId: string, ctUserId: number): boolean {
  return externalId === String(ctUserId);
}

/** e.g. `can't link: EH employee 40213 has a different EH External ID`. Ids only, never a value. */
export function linkBlockedDetail(ehEmployeeId: string, b: LinkBlock): string {
  return `can't link: EH employee ${ehEmployeeId} ${linkBlockedWhy(b)}`;
}

function linkBlockedWhy(b: LinkBlock): string {
  switch (b.kind) {
    case "different_external_id":
      return "has a different EH External ID";
    case "external_id_elsewhere":
      return `isn't theirs: the EH External ID is on EH employee ${b.ehEmployeeId}`;
    case "linked_in_sync":
      return `is already linked to Connecteam user ${b.otherCtUserId}`;
    case "not_found":
      return "is gone from EH";
    case "external_id_rejected":
      return "rejected the EH External ID";
    case "replace_changed":
      return "changed its EH External ID after the replace was confirmed";
    case "replace_unconfirmed":
      return "has a different EH External ID, and no check agrees to replace it";
  }
}

/** Minimal shape of a queue message / batch, so batch routing is runtime-agnostic. */
export interface QueueMessageLike<B> {
  body: B;
  /** Delivery number, starting at 1 (Cloudflare's `Message.attempts`). */
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

const RETRY_BASE_DELAY_SECONDS = 30;
const RETRY_MAX_DELAY_SECONDS = 8 * 60;

/**
 * How long to wait before redelivering a job whose delivery number `attempts`
 * just failed (issue #90). With no delay, Cloudflare redelivers a retry in the
 * next batch, so all 5 retries could be spent within seconds of a blip.
 * Doubling from 30 s (30, 60, 120, 240, 480) puts the last delivery ~15.5 min
 * after the first: long enough to ride out a short outage, and well inside
 * the 1 h Correction claim, so a late retry can't re-send a message
 * (ADR-0007). `test/sync-consumer.test.ts` checks both against `max_retries`.
 */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(RETRY_BASE_DELAY_SECONDS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_DELAY_SECONDS);
}
export interface QueueBatchLike<B> {
  queue: string;
  messages: readonly QueueMessageLike<B>[];
}

/**
 * Route one delivered batch. Messages off the dead-letter queue raise a System
 * alert and are always acked; sync messages ack on a terminal outcome and retry
 * on a retryable fault or an unexpected throw.
 */
export async function dispatchBatch(
  batch: QueueBatchLike<SyncJob>,
  deps: SyncDeps,
  dlqName: string,
): Promise<void> {
  if (batch.queue === dlqName) return dispatchDeadLetters(batch, deps);

  // Connecteam fires one `user_updated` delivery per changed field, so a single
  // profile edit arrives as a burst of jobs for the same user in one batch.
  // Run only the newest per user; ack the rest without running a sync, a message
  // or a failure-cycle bump. They still count toward `acked_total` — every
  // enqueued message must land in `acked_total` or `dl_total` or the /health
  // `queueBacklog` gauge (enqueued - acked - dead-lettered) never returns to 0.
  // (A burst split across batches is still deduped by the stale-event guard in
  // runSyncJob once the first job has written `lastSyncedTs`.)
  let acked = 0;
  const newestPerUser = new Map<number, QueueMessageLike<SyncJob>>();
  for (const message of batch.messages) {
    const prev = newestPerUser.get(message.body.ctUserId);
    if (!prev || message.body.eventTimestamp > prev.body.eventTimestamp) {
      if (prev) {
        prev.ack();
        acked++;
      }
      newestPerUser.set(message.body.ctUserId, message);
    } else {
      message.ack();
      acked++;
    }
  }

  for (const message of newestPerUser.values()) {
    try {
      const outcome = await runSyncJob(message.body, deps);
      if (outcome.status === "retry") message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      else {
        message.ack();
        acked++;
      }
    } catch {
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
  await bump(deps, "acked_total", acked);
}

/** What a dead letter needs: no field map, so it still raises its alert while that can't be used. */
export type DeadLetterDeps = Pick<SyncDeps, "ct" | "store" | "adminChannelId" | "now" | "onSystemAlert">;

export async function dispatchDeadLetters(batch: QueueBatchLike<SyncJob>, deps: DeadLetterDeps): Promise<void> {
  for (const message of batch.messages) {
    try {
      await handleDeadLetter(message.body, deps);
    } catch {
      // Best effort - a failed alert must not loop the dead-letter queue.
    } finally {
      message.ack();
    }
  }
  await bump(deps, "dl_total", batch.messages.length);
}

async function bump(deps: Pick<SyncDeps, "store">, key: string, delta: number): Promise<void> {
  if (delta > 0) await deps.store.bumpCounter(key, delta);
}

/** The employee's name for an alert about a failure. A failed lookup just falls back to the id. */
async function bestEffortPerson(deps: Pick<SyncDeps, "ct">, ctUserId: number): Promise<PersonRef> {
  try {
    const res = await deps.ct.getUser(ctUserId);
    if (res.outcome === "ok" && res.data) return { ctUserId, firstName: res.data.firstName, lastName: res.data.lastName };
  } catch {
    // keep the id-only ref
  }
  return { ctUserId };
}

/** DLQ handler: a job that exhausted its retries. Raise a System alert. */
export async function handleDeadLetter(
  job: SyncJob,
  deps: DeadLetterDeps,
): Promise<void> {
  const now = deps.now ?? Date.now;
  // A confirmed pair still waiting its turn sends no message, whatever failed (#258).
  const unlinked = await deps.store.unlinkedFrom(job.ctUserId);
  const pending = decidedSince(await deps.store.getPendingLink(job.ctUserId), unlinked);
  // Unlinked, or left out, while it was failing (#312): only an address that may be blank in EH still matters.
  if (unlinked && pending === null) return;
  if (await deps.store.isNotIncluded(job.ctUserId)) {
    const marker = await readAddressMarker(deps.store, job.ctUserId);
    if (marker > 0) await postAddressLost(deps, job.ctUserId, marker, now());
    return;
  }
  if (isConfirmedPair(pending, await deps.store.getEmployeeLink(job.ctUserId)) && !(await deps.store.mayLinkNow(job.ctUserId))) return;

  const detail = `every retry failed, so the cause outlasted a short blip (trigger "${job.reason}")`;

  // A user whose job keeps dead-lettering (EH auth down, a mapping bug) would
  // otherwise post an identical alert on every retry-exhaustion. Post it once
  // per window; the audit row below is still written every time.
  const key = await noticeKey("system_alert", job.ctUserId, [detail]);
  if (await shouldPostNotice(deps.store, key, SYSTEM_ALERT_NOTICE_DEDUPE_MS, now())) {
    const person = await bestEffortPerson(deps, job.ctUserId);
    // A dead-letter is always acked, so a failed alert can't be retried here.
    // Releasing the claim lets the next dead-letter for this user post it.
    await sendClaimed(deps.store, key, job.ctUserId, "system_alert", () =>
      deps.ct.sendChannelMessage(deps.adminChannelId, systemAlertMessage(detail, person)),
    );
  }
  await deps.store.appendSyncLog({
    ctUserId: job.ctUserId,
    at: now(),
    outcome: "dead_letter",
    detail: "retries exhausted",
  });
  await deps.store.moveHeldToBack(job.ctUserId);
  // Their address may be blank in EH, which the alert above doesn't say
  // (ADR-0007). EH may be what's down, so it isn't asked: the marker stays for
  // the next sync, whose alert would be this same one.
  const marker = await readAddressMarker(deps.store, job.ctUserId);
  if (marker > 0) await postAddressLost(deps, job.ctUserId, marker, now());
  if (deps.onSystemAlert) {
    await deps.onSystemAlert({ ctUserId: job.ctUserId, reason: `retries exhausted (${job.reason})` });
  }
}

/**
 * Record an Existing-match, Link, Admin success or Can't-link notice in `notice_rollup` (#193, #199, #227). A rolled-up notice's
 * record stands in for its send, so a failed write releases its claims and the
 * job's retry rolls it up. A sent notice keeps its claim, so the retry doesn't
 * post it again; it just goes uncounted toward a burst.
 */
async function recordRollup(
  store: Pick<SyncDeps["store"], "recordNotice" | "setMarker">,
  kind: RollupKind,
  ctUserId: number,
  now: number,
  rollUp: boolean,
  claims: readonly string[],
): Promise<void> {
  try {
    await store.recordNotice(kind, ctUserId, now, rollUp);
  } catch (err) {
    if (rollUp) for (const key of claims) await releaseNotice(store, key);
    throw err;
  }
}

/**
 * One claimed notice that a burst can roll up (ADR-0013), in ADR-0007's
 * order: the caller counts the burst before this, then it's claimed, sent
 * unless rolled up, and recorded in `notice_rollup` (unless `counted` is
 * false). Already claimed in the window: nothing happens. False only when the
 * send failed: its claim is released, and the caller fails the job.
 */
async function postOrRollUp(
  store: SyncDeps["store"],
  n: {
    kind: RollupKind;
    ctUserId: number;
    key: string;
    windowMs: number;
    now: number;
    rollUp: boolean;
    /** Recorded toward a burst. False for a notice that never rolls up (a fixed Correction's ✅). */
    counted?: boolean;
    send: () => Promise<CtResult<null>>;
  },
): Promise<boolean> {
  if (!(await shouldPostNotice(store, n.key, n.windowMs, n.now))) return true;
  if (!n.rollUp && !(await sendClaimed(store, n.key, n.ctUserId, n.kind, n.send))) return false;
  if (n.counted ?? true) await recordRollup(store, n.kind, n.ctUserId, n.now, n.rollUp, [n.key]);
  return true;
}

type SuccessKind = { kind: "first" } | { kind: "fixed"; topics: string[] };

/**
 * Which success (#71) a job that just synced successfully is, judged from the
 * person's state BEFORE this job, or null for an ordinary edit:
 * - an open Correction cycle -> "fixed", with the topics it asked about
 * - never synced before -> "first"
 */
async function successKind(
  link: EmployeeLink | null,
  store: Pick<SyncGateway, "latestCorrectionDetail">,
): Promise<SuccessKind | null> {
  if (link && link.failureCycleCount > 0) {
    const fields = correctionFieldsFromAudit(await store.latestCorrectionDetail(link.ctUserId));
    return { kind: "fixed", topics: correctionTopics(fields.map((field) => ({ field, reason: "" }))) };
  }
  return hasSyncedBefore(link) ? null : { kind: "first" };
}

function employeeSuccessText(s: SuccessKind, note: string): string {
  return s.kind === "first" ? firstSyncMessage(note) : correctionFixedMessage(s.topics, note);
}

function adminSuccessText(s: SuccessKind, person: PersonRef): string {
  return s.kind === "first" ? adminFirstSyncMessage(person) : adminCorrectionFixedMessage(person, s.topics);
}

/** The retry for a failed Employment Hero call. */
function ehRetry(res: Exclude<EhResult<unknown>, { outcome: "ok" }>): SyncJobOutcome {
  return res.outcome === "retryable"
    ? { status: "retry", reason: `employment hero unavailable: ${res.detail}` }
    : { status: "retry", reason: `employment hero error ${res.status}` };
}

function sendFailed(notice: NoticeKind): SyncJobOutcome {
  return { status: "retry", reason: `connecteam send failed: ${notice}` };
}

function outcomeLabel(decision: SyncDecision): SyncOutcomeLabel {
  switch (decision.kind) {
    case "ok":
      return "ok";
    case "correction":
      return "correction";
    case "follow_up":
      return "follow_up";
    case "retry":
      return "retry";
  }
}

/**
 * Fields safe to compare on read-back: plain string pass-throughs only. Dates,
 * zero-pads, phone, dropdowns and locations are skipped - EH may return them in
 * a different-but-equivalent format, which would read as a false mismatch. TFN
 * and bank values are never re-fetched.
 */
function readBackFields(map: FieldMap): string[] {
  return map.fields
    .filter((f) => !f.sensitive && !f.map && (f.transform === "trimString" || f.transform === "lowerTrim"))
    .map((f) => f.eh);
}
