/**
 * Drizzle-backed {@link SyncGateway} over the D1 database. The only place the
 * Worker talks SQL. Compiled into the Worker bundle, not the node test project -
 * unit tests use a fake gateway instead.
 */
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { archivedUser, employeeMap, linkTrial, noticeRollup, notIncluded, onboardingState, pendingLink, syncLog, syncMeta, unlinkedFrom, unlinkedUser } from "./schema.js";
import type {
  ArchivedGateway,
  Baseline,
  EmployeeLink,
  EmployeeLinkPatch,
  LinkGateway,
  PendingLink,
  RolledUpNotice,
  RollupGateway,
  RollupKind,
  SyncGateway,
  SyncLogEntry,
} from "../sync/gateway.js";
import type { OnboardingStateRow } from "../cron/sweep.js";
import type { OnboardingAssignment } from "../connecteam/types.js";
import {
  LINK_LIST_SQL,
  NOT_INCLUDED_SQL,
  LINKING_RELEASED_AT,
  LINKING_STARTED_AT,
  linkCounts,
  linkingState,
  linksToQueue,
  mayLink,
  pairsWaitingTheirTurn,
  parseLinkList,
  type LinkJob,
  type LinkList,
  type LinkListCounts,
} from "../sync/linking.js";
import { PART_FILLED_PREFIX, type PartFilled, type PartFilledDeps } from "../sync/waiting.js";
import { ROSTER_QUERY_SQL, parseRosterRows, type RosterRow } from "../status/roster.js";

/** The `sync_log` detail for someone Connecteam no longer returns. */
const ARCHIVED_DETAIL = "archived or deleted in Connecteam";

export class SyncStore implements SyncGateway, LinkGateway, RollupGateway, ArchivedGateway, Pick<PartFilledDeps["store"], "listPartFilled" | "markPartFilledTold"> {
  readonly #db: DrizzleD1Database;
  readonly #raw: D1Database;

  constructor(d1: D1Database) {
    this.#db = drizzle(d1);
    this.#raw = d1;
  }

  async getEmployeeLink(ctUserId: number): Promise<EmployeeLink | null> {
    const [row] = await this.#db
      .select()
      .from(employeeMap)
      .where(eq(employeeMap.ctUserId, ctUserId))
      .limit(1);
    if (!row) return null;
    return toEmployeeLink(row);
  }

  /** The Connecteam userId already linked to this EH employee id, if any (collision check). */
  async findByEhEmployeeId(ehEmployeeId: string): Promise<number | null> {
    const [row] = await this.#db
      .select({ ctUserId: employeeMap.ctUserId })
      .from(employeeMap)
      .where(eq(employeeMap.ehEmployeeId, ehEmployeeId))
      .limit(1);
    return row?.ctUserId ?? null;
  }

  async saveEmployeeLink(patch: EmployeeLinkPatch): Promise<void> {
    const now = Date.now();
    const lastOutcome = patch.lastOutcome ?? null;
    await this.#db
      .insert(employeeMap)
      .values({
        ctUserId: patch.ctUserId,
        ehEmployeeId: patch.ehEmployeeId,
        lastSyncedTs: patch.lastSyncedTs,
        lastPayloadHash: patch.lastPayloadHash,
        lastOutcome,
        externalId: patch.externalId ?? null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: employeeMap.ctUserId,
        set: {
          ehEmployeeId: patch.ehEmployeeId,
          lastSyncedTs: patch.lastSyncedTs,
          lastPayloadHash: patch.lastPayloadHash,
          lastOutcome,
          externalId: keepFirstExternalId,
          updatedAt: now,
        },
        // A job already running when the admin unlinked them (#312) can't put the EH employee back.
        setWhere: sql`excluded.eh_employee_id IS NULL OR NOT EXISTS (SELECT 1 FROM unlinked_from WHERE unlinked_from.ct_user_id = excluded.ct_user_id)`,
      });
  }

  // --- daily EH-status recheck pass (issue #43) ---

  /** Every `employee_map` row whose last attempt ended in a Manual-follow-up, less anyone left out (#312). */
  async listFollowUpLinks(): Promise<EmployeeLink[]> {
    const rows = await this.#db
      .select()
      .from(employeeMap)
      .where(and(eq(employeeMap.lastOutcome, "follow_up"), isNotNull(employeeMap.ehEmployeeId), sql`${employeeMap.ctUserId} NOT IN (${sql.raw(NOT_INCLUDED_SQL)})`));
    return rows.map(toEmployeeLink);
  }

  /** Every Held employee, least recently updated first (#155), less the pairs whose turn to link hasn't come (#258) people known to be archived (#263), and anyone left out or unlinked and not decided on since (#312): their job would do nothing. */
  async listHeldLinks(): Promise<number[]> {
    const rows = await this.#db
      .select({ ctUserId: employeeMap.ctUserId })
      .from(employeeMap)
      .where(eq(employeeMap.lastOutcome, "existing_match"))
      .orderBy(asc(employeeMap.updatedAt), asc(employeeMap.ctUserId));
    const { results: byAdmin } = await this.#raw
      .prepare(`${NOT_INCLUDED_SQL} UNION SELECT ct_user_id FROM unlinked_from WHERE ct_user_id NOT IN (SELECT ct_user_id FROM pending_link)`)
      .all<{ ct_user_id: number }>();
    const leftOut = new Set([...pairsWaitingTheirTurn(await this.readLinkList()), ...(await this.listArchived()), ...byAdmin.map((r) => r.ct_user_id)]);
    return rows.map((r) => r.ctUserId).filter((id) => !leftOut.has(id));
  }

  async moveHeldToBack(ctUserId: number): Promise<void> {
    await this.#db
      .update(employeeMap)
      .set({ updatedAt: Date.now() })
      .where(and(eq(employeeMap.ctUserId, ctUserId), eq(employeeMap.lastOutcome, "existing_match")));
  }

  // --- people archived in Connecteam (#263) ---

  async markArchived(ctUserId: number, at: number): Promise<void> {
    // One batch, audit row first: it's added only while they aren't recorded yet.
    await this.#raw.batch([
      this.#raw
        .prepare(
          "INSERT INTO sync_log (ct_user_id, at, outcome, detail) SELECT ?1, ?2, 'archived', ?3 " +
            "WHERE NOT EXISTS (SELECT 1 FROM archived_user WHERE ct_user_id = ?1)",
        )
        .bind(ctUserId, at, ARCHIVED_DETAIL),
      this.#raw.prepare("INSERT OR IGNORE INTO archived_user (ct_user_id, found_at) VALUES (?1, ?2)").bind(ctUserId, at),
    ]);
  }

  async clearArchived(ctUserId: number): Promise<void> {
    await this.#db.delete(archivedUser).where(eq(archivedUser.ctUserId, ctUserId));
  }

  async requeueUnarchived(ctUserIds: readonly number[]): Promise<void> {
    // As one JSON parameter: D1 takes at most 100 bound ones.
    const ids = JSON.stringify(ctUserIds);
    const archived = "SELECT ct_user_id FROM archived_user WHERE ct_user_id IN (SELECT value FROM json_each(?1))";
    await this.#raw.batch([
      this.#raw.prepare(`UPDATE pending_link SET queued_at = NULL WHERE ct_user_id IN (${archived})`).bind(ids),
      this.#raw.prepare("DELETE FROM archived_user WHERE ct_user_id IN (SELECT value FROM json_each(?1))").bind(ids),
    ]);
  }

  async listArchived(): Promise<number[]> {
    return (await this.#db.select({ ctUserId: archivedUser.ctUserId }).from(archivedUser)).map((r) => r.ctUserId);
  }

  async getFailureCount(ctUserId: number): Promise<number> {
    const [row] = await this.#db
      .select({ n: employeeMap.failureCycleCount })
      .from(employeeMap)
      .where(eq(employeeMap.ctUserId, ctUserId))
      .limit(1);
    return row?.n ?? 0;
  }

  async setFailureCount(ctUserId: number, count: number): Promise<void> {
    const now = Date.now();
    await this.#db
      .insert(employeeMap)
      .values({ ctUserId, failureCycleCount: count, updatedAt: now })
      .onConflictDoUpdate({
        target: employeeMap.ctUserId,
        set: { failureCycleCount: count, updatedAt: now },
      });
  }

  async appendSyncLog(entry: SyncLogEntry): Promise<void> {
    await this.#db.insert(syncLog).values({
      ctUserId: entry.ctUserId,
      at: entry.at,
      outcome: entry.outcome,
      detail: entry.detail,
    });
  }

  async latestCorrectionDetail(ctUserId: number): Promise<string | null> {
    const [row] = await this.#db
      .select({ detail: syncLog.detail })
      .from(syncLog)
      .where(and(eq(syncLog.ctUserId, ctUserId), eq(syncLog.outcome, "correction")))
      .orderBy(desc(syncLog.id))
      .limit(1);
    return row?.detail ?? null;
  }

  /** True if `onboarding_state` has ever recorded this person as `completed` (ADR-0002). */
  async hasBeenApproved(ctUserId: number): Promise<boolean> {
    const [row] = await this.#db
      .select({ assignmentId: onboardingState.assignmentId })
      .from(onboardingState)
      .where(and(eq(onboardingState.ctUserId, ctUserId), eq(onboardingState.status, "completed")))
      .limit(1);
    return row !== undefined;
  }

  // --- cron approval sweep (issue #7) ---

  async readOnboardingState(): Promise<OnboardingStateRow[]> {
    const rows = await this.#db.select().from(onboardingState);
    return rows.map((r) => ({
      assignmentId: r.assignmentId,
      ctUserId: r.ctUserId,
      status: r.status,
      isWaitingApproval: r.isWaitingApproval,
    }));
  }

  async writeOnboardingState(
    assignments: readonly OnboardingAssignment[],
    seenAt: number,
  ): Promise<void> {
    for (const a of assignments) {
      await this.#db
        .insert(onboardingState)
        .values({
          assignmentId: a.id,
          ctUserId: a.userId,
          status: a.status,
          isWaitingApproval: a.isWaitingApproval,
          seenAt,
        })
        .onConflictDoUpdate({
          target: onboardingState.assignmentId,
          set: {
            ctUserId: a.userId,
            status: a.status,
            isWaitingApproval: a.isWaitingApproval,
            seenAt,
          },
        });
    }
  }

  // --- linking Pre-existing employees (ADR-0009, ADR-0010) ---

  /** The linking state, the Link list and the trial's people, in one read (#258). */
  async readLinkList(): Promise<LinkList> {
    const { results } = await this.#raw.prepare(LINK_LIST_SQL).all();
    return parseLinkList(results);
  }

  /** Who on the Link list the sweep should queue now, and why ({@link linksToQueue}), then anyone included again (#312), to send what they changed meanwhile. */
  async listUnsyncedLinks(): Promise<LinkJob[]> {
    const jobs = linksToQueue(await this.readLinkList());
    const queued = new Set(jobs.map((j) => j.ctUserId));
    const back = await this.#db.select({ ctUserId: notIncluded.ctUserId }).from(notIncluded).where(isNotNull(notIncluded.endedAt));
    return [...jobs, ...back.filter((p) => !queued.has(p.ctUserId)).map((p): LinkJob => ({ ...p, reason: "profile_update" }))];
  }

  async mayLinkNow(ctUserId: number): Promise<boolean> {
    const state = linkingState(await this.readMeta([LINKING_STARTED_AT, LINKING_RELEASED_AT]));
    if (state !== "trial") return mayLink(state, false);
    const [row] = await this.#db
      .select({ ctUserId: linkTrial.ctUserId })
      .from(linkTrial)
      .where(eq(linkTrial.ctUserId, ctUserId))
      .limit(1);
    return mayLink(state, row !== undefined);
  }

  /** Mark these people's pending links as queued, and forget they were ever left out if they're included again (#312). */
  async markLinksQueued(ctUserIds: readonly number[]): Promise<void> {
    if (ctUserIds.length === 0) return;
    await this.#db.delete(notIncluded).where(and(inArray(notIncluded.ctUserId, [...ctUserIds]), isNotNull(notIncluded.endedAt)));
    await this.#db
      .update(pendingLink)
      .set({ queuedAt: Date.now() })
      .where(inArray(pendingLink.ctUserId, [...ctUserIds]));
  }

  async isUndecided(ctUserId: number): Promise<boolean> {
    const [row] = await this.#db
      .select({ ctUserId: unlinkedUser.ctUserId })
      .from(unlinkedUser)
      .where(and(eq(unlinkedUser.ctUserId, ctUserId), eq(unlinkedUser.decision, "undecided")))
      .limit(1);
    return row !== undefined;
  }

  async unlinkedFrom(ctUserId: number): Promise<string | null> {
    const [row] = await this.#db.select({ from: unlinkedFrom.ehEmployeeId }).from(unlinkedFrom).where(eq(unlinkedFrom.ctUserId, ctUserId)).limit(1);
    return row?.from ?? null;
  }

  async clearUnlinked(ctUserId: number): Promise<void> {
    await this.#db.delete(unlinkedFrom).where(eq(unlinkedFrom.ctUserId, ctUserId));
  }

  async isNotIncluded(ctUserId: number): Promise<boolean> {
    const [row] = await this.#db
      .select({ ctUserId: notIncluded.ctUserId })
      .from(notIncluded)
      .where(and(eq(notIncluded.ctUserId, ctUserId), isNull(notIncluded.endedAt)))
      .limit(1);
    return row !== undefined;
  }

  // --- details left part-filled (#312) ---

  async listPartFilled(before: number): Promise<PartFilled[]> {
    const { results } = await this.#raw
      .prepare(
        "SELECT CAST(substr(key, ?1) AS INTEGER) AS ctUserId, num AS since FROM sync_meta " +
          "WHERE key GLOB ?2 AND num > 0 AND num <= ?3 " +
          `AND ctUserId NOT IN (SELECT ct_user_id FROM archived_user UNION SELECT ct_user_id FROM unlinked_from UNION ${NOT_INCLUDED_SQL}) ORDER BY num, ctUserId`,
      )
      .bind(PART_FILLED_PREFIX.length + 1, `${PART_FILLED_PREFIX}*`, before)
      .all<PartFilled>();
    return results;
  }

  /** Kept as a negative time: still waiting, so an edit that leaves it part-filled doesn't start another wait. */
  async markPartFilledTold({ ctUserId, since }: PartFilled): Promise<void> {
    await this.swapMarker(`${PART_FILLED_PREFIX}${ctUserId}`, since, -since);
  }

  async getPendingLink(ctUserId: number): Promise<PendingLink | null> {
    const [row] = await this.#db
      .select(pendingLinkColumns)
      .from(pendingLink)
      .where(eq(pendingLink.ctUserId, ctUserId))
      .limit(1);
    return row ? asPendingLink(row) : null;
  }

  async listPendingLinks(): Promise<PendingLink[]> {
    return (await this.#db.select(pendingLinkColumns).from(pendingLink)).map(asPendingLink);
  }

  async savePendingLink(link: PendingLink): Promise<void> {
    await this.#db
      .insert(pendingLink)
      .values({ ...link, baseline: link.baseline ? JSON.stringify(link.baseline) : null, externalIdToReplace: link.externalIdToReplace ?? null })
      .onConflictDoUpdate({
        target: pendingLink.ctUserId,
        set: {
          ehEmployeeId: link.ehEmployeeId,
          confirmedAt: link.confirmedAt,
          queuedAt: null,
          baseline: link.baseline ? JSON.stringify(link.baseline) : null,
          externalIdToReplace: link.externalIdToReplace ?? null,
        },
      });
  }

  async deletePendingLink(ctUserId: number): Promise<void> {
    await this.#db.delete(pendingLink).where(eq(pendingLink.ctUserId, ctUserId));
  }

  async completeLink(patch: EmployeeLinkPatch, linkedAt: number, baseline: Baseline): Promise<void> {
    const now = Date.now();
    const linked = {
      ehEmployeeId: patch.ehEmployeeId,
      lastSyncedTs: patch.lastSyncedTs,
      lastPayloadHash: patch.lastPayloadHash,
      lastOutcome: patch.lastOutcome ?? null,
      linkedAt,
      baseline: JSON.stringify(baseline),
      updatedAt: now,
    };
    await this.#db.batch([
      this.#db
        .insert(employeeMap)
        .values({ ctUserId: patch.ctUserId, ...linked, externalId: patch.externalId ?? null })
        .onConflictDoUpdate({ target: employeeMap.ctUserId, set: { ...linked, externalId: keepFirstExternalId } }),
      this.#db.delete(pendingLink).where(eq(pendingLink.ctUserId, patch.ctUserId)),
      this.#db.delete(unlinkedFrom).where(eq(unlinkedFrom.ctUserId, patch.ctUserId)),
    ]);
  }

  async markLinked(ctUserId: number, linkedAt: number, baseline: Baseline): Promise<void> {
    await this.#db
      .update(employeeMap)
      .set({ linkedAt, baseline: JSON.stringify(baseline), updatedAt: Date.now() })
      .where(eq(employeeMap.ctUserId, ctUserId));
  }

  async saveBaseline(ctUserId: number, baseline: Baseline): Promise<void> {
    await this.#db
      .update(employeeMap)
      .set({ baseline: JSON.stringify(baseline), updatedAt: Date.now() })
      .where(eq(employeeMap.ctUserId, ctUserId));
  }

  // --- operational counters / markers for /health (issue #9) ---

  /** Add `delta` to a counter, creating it at `delta` if absent. */
  async bumpCounter(key: string, delta: number): Promise<void> {
    if (delta === 0) return;
    const now = Date.now();
    await this.#db
      .insert(syncMeta)
      .values({ key, num: delta, updatedAt: now })
      .onConflictDoUpdate({
        target: syncMeta.key,
        set: { num: sql`${syncMeta.num} + ${delta}`, updatedAt: now },
      });
  }

  /** Set a marker to an absolute value (e.g. a "last ok" timestamp). */
  async setMarker(key: string, value: number): Promise<void> {
    const now = Date.now();
    await this.#db
      .insert(syncMeta)
      .values({ key, num: value, updatedAt: now })
      .onConflictDoUpdate({ target: syncMeta.key, set: { num: value, updatedAt: now } });
  }

  async swapMarker(key: string, from: number, to: number): Promise<boolean> {
    const set = { num: to, updatedAt: Date.now() };
    // A marker never set has no row.
    const changed =
      from === 0
        ? await this.#db
            .insert(syncMeta)
            .values({ key, ...set })
            .onConflictDoUpdate({ target: syncMeta.key, set, setWhere: eq(syncMeta.num, 0) })
            .returning({ key: syncMeta.key })
        : await this.#db
            .update(syncMeta)
            .set(set)
            .where(and(eq(syncMeta.key, key), eq(syncMeta.num, from)))
            .returning({ key: syncMeta.key });
    return changed.length > 0;
  }

  /** Read named counters/markers; missing keys come back as 0. */
  async readMeta(keys: string[]): Promise<Record<string, number>> {
    const rows = await this.#db.select().from(syncMeta);
    const found = new Map(rows.map((r) => [r.key, r.num]));
    return Object.fromEntries(keys.map((k) => [k, found.get(k) ?? 0]));
  }

  // --- Bulk summary (#193, ADR-0013) ---

  async countRecentNotices(kind: RollupKind, since: number): Promise<number> {
    const [row] = await this.#db
      .select({ n: count() })
      .from(noticeRollup)
      .where(and(eq(noticeRollup.kind, kind), gte(noticeRollup.at, since)));
    return row?.n ?? 0;
  }

  /**
   * One row per person and kind: a later notice replaces the earlier one, and
   * takes them out of any summary they were picked for, as it's a new notice.
   */
  async recordNotice(kind: RollupKind, ctUserId: number, at: number, rolledUp: boolean): Promise<void> {
    await this.#db
      .insert(noticeRollup)
      .values({ kind, ctUserId, at, rolledUp })
      .onConflictDoUpdate({ target: [noticeRollup.kind, noticeRollup.ctUserId], set: { at, rolledUp, summaryAt: null } });
  }

  async listRolledUp(kind: RollupKind): Promise<RolledUpNotice[]> {
    return this.#db
      .select({ ctUserId: noticeRollup.ctUserId, at: noticeRollup.at, summaryAt: noticeRollup.summaryAt })
      .from(noticeRollup)
      .where(and(eq(noticeRollup.kind, kind), eq(noticeRollup.rolledUp, true)))
      .orderBy(asc(noticeRollup.at), asc(noticeRollup.ctUserId));
  }

  async assignSummary(kind: RollupKind, summaryAt: number): Promise<number> {
    await this.#db
      .update(noticeRollup)
      .set({ summaryAt })
      .where(and(eq(noticeRollup.kind, kind), eq(noticeRollup.rolledUp, true), isNull(noticeRollup.summaryAt)));
    const [row] = await this.#db
      .select({ n: count() })
      .from(noticeRollup)
      .where(and(eq(noticeRollup.kind, kind), eq(noticeRollup.summaryAt, summaryAt)));
    return row?.n ?? 0;
  }

  /** The rows stay, so a cleared notice still counts toward a burst. */
  async clearSummary(kind: RollupKind, summaryAt: number): Promise<void> {
    await this.#db
      .update(noticeRollup)
      .set({ rolledUp: false, summaryAt: null })
      .where(and(eq(noticeRollup.kind, kind), eq(noticeRollup.summaryAt, summaryAt)));
  }

  async releaseSummary(kind: RollupKind, summaryAt: number): Promise<void> {
    await this.#db
      .update(noticeRollup)
      .set({ summaryAt: null })
      .where(and(eq(noticeRollup.kind, kind), eq(noticeRollup.summaryAt, summaryAt)));
  }

  // --- sync-status roster (issue #44) ---

  /**
   * Every person we have ever seen, joined with their latest `sync_log` row -
   * see `ROSTER_QUERY_SQL` (src/status/roster.ts) for why the id set is a UNION
   * of `employee_map` and `sync_log` rather than just `employee_map`. Raw SQL,
   * not drizzle, so `GET /health` (src/health.ts) can run the exact same query
   * text through its own minimal D1 surface and never drift from this store.
   */
  async listRosterRows(): Promise<RosterRow[]> {
    const { results } = await this.#raw.prepare(ROSTER_QUERY_SQL).all();
    return parseRosterRows(results);
  }

  /** The Link list's counts for the weekly digest (#156, #258). */
  async countLinkList(): Promise<LinkListCounts> {
    return linkCounts(await this.readLinkList());
  }
}

function toEmployeeLink(row: typeof employeeMap.$inferSelect): EmployeeLink {
  return {
    ctUserId: row.ctUserId,
    ehEmployeeId: row.ehEmployeeId,
    lastSyncedTs: row.lastSyncedTs,
    failureCycleCount: row.failureCycleCount,
    lastPayloadHash: row.lastPayloadHash,
    lastOutcome: row.lastOutcome,
    linkedAt: row.linkedAt,
    baseline: parseBaseline(row.baseline),
    externalId: row.externalId,
  };
}

/** On an upsert, the stored match key wins over the new one: it's fixed at first sync (ADR-0011). */
/** A `pending_link` row as {@link PendingLink}: the sweep's own `queued_at` stays inside the store. */
const pendingLinkColumns = {
  ctUserId: pendingLink.ctUserId,
  ehEmployeeId: pendingLink.ehEmployeeId,
  confirmedAt: pendingLink.confirmedAt,
  baseline: pendingLink.baseline,
  externalIdToReplace: pendingLink.externalIdToReplace,
};

/** A `pending_link` row with its Baseline read (#230) and its replace choice (#226), each absent when there's none. */
function asPendingLink({
  baseline,
  externalIdToReplace,
  ...row
}: { ctUserId: number; ehEmployeeId: string | null; confirmedAt: number; baseline: string | null; externalIdToReplace: string | null }): PendingLink {
  const read = parseBaseline(baseline);
  return { ...row, ...(read ? { baseline: read } : {}), ...(externalIdToReplace === null ? {} : { externalIdToReplace }) };
}

const keepFirstExternalId = sql`coalesce(${employeeMap.externalId}, excluded.external_id)`;

/** The stored Baseline, or null when there is none or it isn't the shape we write. */
export function parseBaseline(text: string | null): Baseline | null {
  if (!text) return null;
  try {
    const b = JSON.parse(text) as Partial<Baseline>;
    if (typeof b.keyId !== "string" || !b.units || typeof b.units !== "object" || Array.isArray(b.units)) return null;
    if (!Object.values(b.units).every((v) => typeof v === "string")) return null;
    // `filled` (#152) is kept only when it's the shape we write; without it the
    // Baseline still works, as one taken before it existed.
    const filled =
      b.filled && typeof b.filled === "object" && !Array.isArray(b.filled) &&
      Object.values(b.filled).every((v) => Array.isArray(v) && v.every((f) => typeof f === "string"))
        ? b.filled
        : undefined;
    return {
      keyId: b.keyId,
      units: b.units,
      ...(filled ? { filled } : {}),
      ...(b.rulesKnown === true ? { rulesKnown: true } : {}),
      ...(typeof b.smsfFingerprint === "string" || b.smsfFingerprint === null ? { smsfFingerprint: b.smsfFingerprint } : {}),
    };
  } catch {
    return null;
  }
}
