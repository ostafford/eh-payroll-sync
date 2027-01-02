/**
 * The narrow D1 surface the sync consumer needs. Kept as an interface (not a
 * `D1Database`) so the consumer stays node-testable with a fake; the concrete
 * drizzle-backed implementation is {@link ../db/store.SyncStore}, compiled only
 * into the Worker.
 */
import type { CycleStore } from "./cycles.js";
import type { LinkListCounts } from "./linking.js";
import type { RosterRow } from "../status/roster.js";

/** How an attempt ended. Matches the `employee_map.last_outcome` enum in {@link ../db/schema}. */
export type SyncOutcomeLabel =
  | "ok"
  | "correction"
  | "follow_up"
  | "retry"
  | "dead_letter"
  | "resolved"
  | "collision"
  /** Left out of the sync by choice (`rules.exclude`): no EH write, no message. */
  | "excluded"
  /** A Held employee: the Pre-create check found them already in EH, or the link stage left them undecided (#264), so nothing was written (ADR-0010). */
  | "existing_match";

/**
 * Every `sync_log.outcome`. `archived`: Connecteam no longer returns them
 * (archived or deleted), logged once (#263). Never saved as anyone's last
 * outcome, and no reader lets it replace one.
 */
export type AuditOutcome = SyncOutcomeLabel | "archived";

/** One row of `employee_map`, as the consumer reads it. */
export interface EmployeeLink {
  ctUserId: number;
  ehEmployeeId: string | null;
  lastSyncedTs: number | null;
  failureCycleCount: number;
  lastPayloadHash: string | null;
  /** The outcome of the most recent attempt, or undefined if not tracked by this store. */
  lastOutcome?: SyncOutcomeLabel | null;
  /** When this person became a Linked employee (epoch ms); null or undefined for everyone else. */
  linkedAt?: number | null;
  /** A Linked employee's Baseline (ADR-0009); null until it is taken, or if what's stored can't be read. */
  baseline?: Baseline | null;
  /**
   * The Payroll ID used at their first sync or link (ADR-0011): every later
   * lookup, upsert and read-back uses it. Null or undefined until then.
   */
  externalId?: string | null;
}

/**
 * A Linked employee's Baseline (ADR-0009): one keyed fingerprint per unit, and
 * the id of the `BASELINE_KEY` that made them. Never a value.
 */
export interface Baseline {
  keyId: string;
  /** Unit name -> HMAC-SHA-256 fingerprint of that unit's mapped value. */
  units: Record<string, string>;
  /**
   * Unit name -> the EH field names in it that held a value: names only,
   * never values (ADR-0001). Tells a cleared field from an unchanged one
   * (#152). Absent on a Baseline taken before it existed.
   */
  filled?: Record<string, string[]>;
  /**
   * `filled` lists the units the field map's `rules` build (super, tax
   * declaration) too, blank or not (#266), so one missing from it was added
   * to the map later. Absent on a Baseline taken before that: a missing
   * `super` there may just have been blank.
   */
  rulesKnown?: true;
  /**
   * The fingerprint of their self-managed super fund's ABN, or null for none.
   * Not a unit: nothing about it is ever sent, but a new one is told to the
   * admin (ADR-0009). Absent on a Baseline taken before it was kept, or with
   * no super rule in the field map.
   */
  smsfFingerprint?: string | null;
}

/** One `pending_link` row: a decision the admin saved in the link stage, waiting for its turn to link, or for a new hire's approval. */
export interface PendingLink {
  ctUserId: number;
  /** The EH employee to link to, or null for "New hire, not this person" (ADR-0010). */
  ehEmployeeId: string | null;
  confirmedAt: number;
  /**
   * The Baseline taken when the pair was confirmed (#230): every change after
   * it is sent at the link. Null or absent for a pair confirmed before it was
   * stored (or one that can't be read): the link takes its Baseline then.
   */
  baseline?: Baseline | null;
  /**
   * Set when the admin chose **Link and replace External ID** (#226): the EH
   * External ID they saw then. At the link it's replaced only if EH still
   * holds this and a Pre-create check key agrees. Null or absent: kept, so a
   * different one blocks the link.
   */
  externalIdToReplace?: string | null;
}

/** One `unlinked_from` row (#312). */
export interface Unlinked {
  ehEmployeeId: string;
  /** Only a Link list answer confirmed since then says what the admin wants now. */
  at: number;
}

/** Values written back to `employee_map` after an attempt. */
export interface EmployeeLinkPatch {
  ctUserId: number;
  ehEmployeeId: string | null;
  lastSyncedTs: number | null;
  /**
   * The mapped-payload hash of this attempt, clean or not, so a byte-identical
   * re-delivery is skipped. A real later edit changes the payload and its hash.
   */
  lastPayloadHash: string | null;
  /** The outcome of this attempt (issue #43); optional so existing callers still compile. */
  lastOutcome?: SyncOutcomeLabel | null;
  /**
   * The Payroll ID EH accepted this attempt under. Stored only if the row has
   * none yet: the first one is kept for good (ADR-0011).
   */
  externalId?: string | null;
}

export interface SyncLogEntry {
  ctUserId: number;
  at: number;
  outcome: AuditOutcome;
  /** Redaction-safe: field NAMES + status hints only, never a value. */
  detail: string;
}

export interface SyncGateway extends CycleStore {
  getEmployeeLink(ctUserId: number): Promise<EmployeeLink | null>;
  saveEmployeeLink(patch: EmployeeLinkPatch): Promise<void>;
  appendSyncLog(entry: SyncLogEntry): Promise<void>;
  /**
   * True once this person's onboarding-pack assignment has reached
   * `status: completed` at least once (per `onboarding_state`, the approval
   * sweep's own record - see ADR-0002). Gates the `user_updated` webhook path:
   * a `profile_update` job for someone never yet approved is a mid-onboarding
   * field edit, not a real sync-worthy change, and must not write to EH or
   * message anyone. `approval` jobs (enqueued by the sweep the instant it
   * observes the completed transition) are never gated by this - they ARE the
   * approval signal.
   */
  hasBeenApproved(ctUserId: number): Promise<boolean>;
  /**
   * The Connecteam userId already linked to this EH employee id, if any -
   * detects a TFN (or other identity-field) collision. Employment Hero's
   * unstructured-employee endpoint matches/merges by TFN internally: a POST
   * for a brand-new `externalId` can still land on and silently overwrite an
   * EXISTING employee (even relabelling its `externalId`) if the TFN matches.
   * Our own read-back check can't catch this - EH also updates the
   * `externalId` on the merged record, so a read-back-by-externalId finds
   * exactly what we just sent. Checked after every successful write; a result
   * other than `null`/the current ctUserId means two Connecteam people just
   * got merged into one EH record.
   */
  findByEhEmployeeId(ehEmployeeId: string): Promise<number | null>;
  /**
   * The `detail` of this person's newest `correction` audit row, or null. The
   * "that's fixed" success message (#71) reads what the Correction named.
   */
  latestCorrectionDetail(ctUserId: number): Promise<string | null>;
  /** Add `delta` to an operational counter for /health (queue backlog etc.). */
  bumpCounter(key: string, delta: number): Promise<void>;
  /** Read named `sync_meta` counters/markers; missing keys come back as 0. */
  readMeta(keys: string[]): Promise<Record<string, number>>;
  /** Set a `sync_meta` marker to an absolute value (e.g. a "notice last sent" ms). */
  setMarker(key: string, value: number): Promise<void>;
  /**
   * Change a `sync_meta` marker from `from` (0: not set) to `to`, in one step
   * and only if it still holds `from`, so of two jobs one changes it. True
   * when this call did.
   */
  swapMarker(key: string, from: number, to: number): Promise<boolean>;
  /**
   * Move this person, if Held, behind every other Held employee in
   * {@link RecheckGateway.listHeldLinks}. Changes nothing else, and nothing
   * for anyone else.
   */
  moveHeldToBack(ctUserId: number): Promise<void>;
}

/**
 * Who is known to be archived in Connecteam (#263). Their own rows stay as
 * they are, so an unarchived person carries on where they were.
 */
export interface ArchivedGateway {
  /** Record someone Connecteam no longer returns, with one audit row: both only the first time. */
  markArchived(ctUserId: number, at: number): Promise<void>;
  /** A job found them in Connecteam: forget they were archived. That job does their sync, so nothing is queued. */
  clearArchived(ctUserId: number): Promise<void>;
  /**
   * Connecteam lists these people as active: forget that they were archived,
   * and let the sweep queue their pending link again, as its last job was
   * skipped. Changes nothing for anyone not recorded as archived.
   */
  requeueUnarchived(ctUserIds: readonly number[]): Promise<void>;
  listArchived(): Promise<number[]>;
}

/**
 * The narrow surface the daily recheck pass (issue #43) needs. A separate
 * interface (not folded into {@link SyncGateway}) so adding it doesn't force
 * every existing fake gateway in the sync-consumer tests to grow a new method.
 */
export interface RecheckGateway
  extends Pick<SyncGateway, "appendSyncLog" | "saveEmployeeLink" | "readMeta" | "setMarker">,
    Pick<ArchivedGateway, "listArchived" | "requeueUnarchived"> {
  /** Every `employee_map` row whose last attempt ended in a Manual-follow-up. */
  listFollowUpLinks(): Promise<EmployeeLink[]>;
  /**
   * The ctUserId of every Held employee (`existing_match`), least recently
   * updated first (#155), less the confirmed pairs whose turn to link hasn't
   * come (#258) and people known to be archived (#263): their job would do
   * nothing and take a place every day.
   */
  listHeldLinks(): Promise<number[]>;
}

/**
 * The storage linking needs: `pending_link` rows and the linked state on
 * `employee_map`. A separate interface for the same reason as
 * {@link RecheckGateway}.
 */
export interface LinkGateway {
  getPendingLink(ctUserId: number): Promise<PendingLink | null>;
  /** Whether the link stage flagged this person and was saved without a decision on them (#264). */
  isUndecided(ctUserId: number): Promise<boolean>;
  /** The EH employee the admin unlinked this person from (#312) and when, until they're linked again or created; else null. */
  unlinkedFrom(ctUserId: number): Promise<Unlinked | null>;
  /** They're in EH through the sync again, so they no longer count as unlinked. */
  clearUnlinked(ctUserId: number): Promise<void>;
  /** Whether the admin chose to leave this person out of the sync (#312). */
  isNotIncluded(ctUserId: number): Promise<boolean>;
  /** Whether this person's confirmed pair may link now, by the linking state (#258, `mayLink` in ./linking.ts). */
  mayLinkNow(ctUserId: number): Promise<boolean>;
  listPendingLinks(): Promise<PendingLink[]>;
  /** Add a pending link, or replace this person's existing one. */
  savePendingLink(link: PendingLink): Promise<void>;
  deletePendingLink(ctUserId: number): Promise<void>;
  /**
   * Record a link just made, in one D1 batch: the
   * `employee_map` row (saved as {@link SyncGateway.saveEmployeeLink} would),
   * marked linked with its first Baseline, and the `pending_link` and
   * `unlinked_from` rows deleted. One batch, so no re-run finds the person synced but not linked.
   */
  completeLink(patch: EmployeeLinkPatch, linkedAt: number, baseline: Baseline): Promise<void>;
  /** Mark an existing `employee_map` row as a Linked employee, with their first Baseline. */
  markLinked(ctUserId: number, linkedAt: number, baseline: Baseline): Promise<void>;
  /** Replace a Linked employee's Baseline (it rolls forward unit by unit, ADR-0009). */
  saveBaseline(ctUserId: number, baseline: Baseline): Promise<void>;
}

/**
 * The narrow surface the sync-status roster (issue #44) needs: every person we
 * have ever seen, joined with their latest `sync_log` row, plus the markers the
 * weekly digest schedules itself off. A separate interface for the same reason
 * as {@link RecheckGateway} - existing fake gateways in other tests don't need
 * to grow this method.
 */
export interface StatusGateway extends Pick<SyncGateway, "readMeta" | "setMarker"> {
  listRosterRows(): Promise<RosterRow[]>;
  countLinkList(): Promise<LinkListCounts>;
}

/**
 * The per-person notices a burst rolls up into one Bulk summary (#193): the
 * one list the type, the `notice_rollup.kind` column and the cron's summaries
 * all come from.
 */
export const ROLLUP_KINDS = ["existing_match", "link", "admin_success", "link_blocked"] as const;
export type RollupKind = (typeof ROLLUP_KINDS)[number];

/** One person a Bulk summary is waiting to count. */
export interface RolledUpNotice {
  ctUserId: number;
  /** When their notice was rolled up (epoch ms). */
  at: number;
  /** The summary they were picked for, by the time it was picked; null until then. */
  summaryAt: number | null;
}

/**
 * The `notice_rollup` table (#193): who got an Existing-match, Link or Admin success notice recently,
 * and who is waiting for a Bulk summary instead. A separate interface for the
 * same reason as {@link RecheckGateway}.
 */
export interface RollupGateway {
  /** How many people got a notice of this kind, sent or rolled up, at or after `since`. */
  countRecentNotices(kind: RollupKind, since: number): Promise<number>;
  /** Record this person's notice: `rolledUp` means it waits for a Bulk summary instead of being sent. */
  recordNotice(kind: RollupKind, ctUserId: number, at: number, rolledUp: boolean): Promise<void>;
  /** Everyone waiting for a Bulk summary of this kind, oldest first. */
  listRolledUp(kind: RollupKind): Promise<RolledUpNotice[]>;
  /**
   * Pick everyone waiting and not yet in a summary for the one stamped
   * `summaryAt`, in one statement, and say how many. Anyone rolled up after
   * waits for the next summary.
   */
  assignSummary(kind: RollupKind, summaryAt: number): Promise<number>;
  /** Stop that summary's people waiting, once it went out. */
  clearSummary(kind: RollupKind, summaryAt: number): Promise<void>;
  /** Put that summary's people back to waiting, as it never went out. */
  releaseSummary(kind: RollupKind, summaryAt: number): Promise<void>;
}
