/**
 * When a confirmed pair may link (#258, ADR-0018): the one place that decides
 * it. The sweep, every sync job, the recheck, the digest and the link stage
 * all ask here, so none can link someone another would hold back.
 *
 * Linking has three states for the whole deployment, kept in `sync_meta` as
 * two times: not started, trial (only the pairs in `link_trial`) and
 * released. No stored time is "not started", so updating a deployment links
 * nobody by itself.
 *
 * A **confirmed pair** here is a Link list row with an EH employee, for
 * someone never synced. Rows marked "New hire, not this person" are new
 * hires: they wait for approval, whatever the state.
 */
import type { EmployeeLink, PendingLink, SyncOutcomeLabel } from "./gateway.js";
import type { SyncJob } from "./job.js";

export type LinkingState = "not_started" | "trial" | "released";

/** `sync_meta` keys: when linking was started and released (epoch ms). Missing or 0: it wasn't. */
export const LINKING_STARTED_AT = "linking_started_at";
export const LINKING_RELEASED_AT = "linking_released_at";

/** The most pairs a trial links before it pauses. With no more than this waiting, starting releases straight away. */
export const TRIAL_SIZE = 5;

export function linkingState(meta: Readonly<Record<string, number>>): LinkingState {
  if ((meta[LINKING_RELEASED_AT] ?? 0) > 0) return "released";
  return (meta[LINKING_STARTED_AT] ?? 0) > 0 ? "trial" : "not_started";
}

/** The rule: may a confirmed pair link now? */
export function mayLink(state: LinkingState, inTrial: boolean): boolean {
  return state === "released" || (state === "trial" && inTrial);
}

/** Outcomes that mean the person has synced successfully before. */
const SYNCED_BEFORE: readonly SyncOutcomeLabel[] = ["ok", "follow_up", "resolved"];

/**
 * Whether EH has accepted a sync for this person. A stored Payroll ID counts
 * whatever came after, since it's stored only once EH accepts a write or link:
 * a later Correction cycle mustn't send them back through linking
 * (#186). A row saved before `lastOutcome` existed counts if it has an EH id.
 * The preflight (scripts/lib/preflight.ts) uses the same rule.
 */
export function hasSyncedBefore(
  link: Pick<EmployeeLink, "lastOutcome" | "ehEmployeeId" | "externalId"> | null,
): boolean {
  if (link === null) return false;
  if (link.externalId != null) return true;
  return link.lastOutcome != null ? SYNCED_BEFORE.includes(link.lastOutcome) : link.ehEmployeeId !== null;
}

/** Whether the sync itself put or found them in EH: an EH id or a Payroll ID is stored for them. */
export const inEhThroughSync = (link: Pick<EmployeeLink, "ehEmployeeId" | "externalId"> | null): boolean =>
  link !== null && (link.ehEmployeeId !== null || link.externalId != null);

/** `sync_meta` keys: this link wrote the Payroll ID to EH, and it replaced another External ID (#226). */
export const linkPutKey = (ctUserId: number, ehEmployeeId: string): string => `link_put:${ctUserId}:${ehEmployeeId}`;
export const linkReplacedKey = (ctUserId: number, ehEmployeeId: string): string => `link_replaced:${ctUserId}:${ehEmployeeId}`;

/** The ids of everyone the admin left out of the sync (#312), less anyone included again. */
export const NOT_INCLUDED_SQL = "SELECT ct_user_id FROM not_included WHERE ended_at IS NULL";

type SyncRecord = Pick<EmployeeLink, "lastOutcome" | "ehEmployeeId" | "externalId" | "linkedAt">;

/**
 * A pair confirmed to an EH employee, for someone never synced: what the
 * linking state holds back. A follow-up can stop a sync before EH is written
 * to (a wrong pay-run setting): with no EH id and no Payroll ID stored, they
 * aren't in EH through the sync, so they still link rather than sync in full.
 */
export function isConfirmedPair<P extends Pick<PendingLink, "ehEmployeeId">>(
  pending: P | null,
  link: SyncRecord | null,
): pending is P & { ehEmployeeId: string } {
  return pending !== null && pending.ehEmployeeId !== null && link?.linkedAt == null && !(hasSyncedBefore(link) && inEhThroughSync(link));
}

/** One person on the Link list, or in the trial (linked or taken off the list since). */
export interface LinkListPerson {
  ctUserId: number;
  /** Their `pending_link` row, or null once linked or taken off the list. */
  pending: { ehEmployeeId: string | null; queued: boolean } | null;
  /** Their `employee_map` row, or null if never attempted. */
  record: SyncRecord | null;
  /** Their onboarding pack was last seen approved. */
  approved: boolean;
  /** Known to be archived in Connecteam (#263). */
  archived: boolean;
  /** The admin left them out of the sync (#312): never queued, tried or counted. */
  notIncluded?: true;
  inTrial: boolean;
  /** A trial person's latest audit outcome since the trial started. */
  trialOutcome: SyncOutcomeLabel | null;
}

export interface LinkList {
  state: LinkingState;
  /** When linking was started (epoch ms), or 0. */
  startedAt: number;
  people: LinkListPerson[];
}

/**
 * The state, everyone on the Link list and everyone in the trial, in one
 * read. The state is a row of its own, so it's there with an empty list too.
 * Ids, outcomes and times only (ADR-0001).
 */
export const LINK_LIST_SQL = `
WITH ids AS (
  SELECT ct_user_id FROM pending_link
  UNION
  SELECT ct_user_id FROM link_trial
),
state AS (
  SELECT
    COALESCE((SELECT num FROM sync_meta WHERE key = '${LINKING_STARTED_AT}'), 0) AS startedAt,
    COALESCE((SELECT num FROM sync_meta WHERE key = '${LINKING_RELEASED_AT}'), 0) AS releasedAt
)
SELECT
  state.startedAt AS startedAt,
  state.releasedAt AS releasedAt,
  ids.ct_user_id AS ctUserId,
  pending_link.ct_user_id IS NOT NULL AS onList,
  pending_link.eh_employee_id AS ehEmployeeId,
  pending_link.queued_at AS queuedAt,
  employee_map.ct_user_id IS NOT NULL AS hasMapRow,
  employee_map.eh_employee_id AS mapEhEmployeeId,
  employee_map.last_outcome AS lastOutcome,
  employee_map.external_id AS externalId,
  employee_map.linked_at AS linkedAt,
  EXISTS (
    SELECT 1 FROM onboarding_state
    WHERE onboarding_state.ct_user_id = ids.ct_user_id AND onboarding_state.status = 'completed'
  ) AS approved,
  EXISTS (SELECT 1 FROM archived_user WHERE archived_user.ct_user_id = ids.ct_user_id) AS archived,
  ids.ct_user_id IN (${NOT_INCLUDED_SQL}) AS notIncluded,
  link_trial.ct_user_id IS NOT NULL AS inTrial,
  (
    SELECT outcome FROM sync_log
    WHERE sync_log.ct_user_id = link_trial.ct_user_id AND sync_log.id > link_trial.after_log_id AND outcome <> 'archived'
    ORDER BY sync_log.id DESC LIMIT 1
  ) AS trialOutcome
FROM state
LEFT JOIN ids ON 1 = 1
LEFT JOIN pending_link ON pending_link.ct_user_id = ids.ct_user_id
LEFT JOIN employee_map ON employee_map.ct_user_id = ids.ct_user_id
LEFT JOIN link_trial ON link_trial.ct_user_id = ids.ct_user_id
ORDER BY ids.ct_user_id
`;

/** Parse the rows {@link LINK_LIST_SQL} returns. */
export function parseLinkList(results: readonly unknown[]): LinkList {
  const rows = results as Array<Record<string, unknown>>;
  const id = (v: unknown) => (v === null || v === undefined ? null : String(v));
  const startedAt = Number(rows[0]?.startedAt ?? 0);
  const releasedAt = Number(rows[0]?.releasedAt ?? 0);
  return {
    state: linkingState({ [LINKING_STARTED_AT]: startedAt, [LINKING_RELEASED_AT]: releasedAt }),
    startedAt,
    people: rows
      .filter((r) => r.ctUserId !== null)
      .map((r) => ({
        ctUserId: Number(r.ctUserId),
        pending: r.onList ? { ehEmployeeId: id(r.ehEmployeeId), queued: r.queuedAt !== null } : null,
        record: r.hasMapRow
          ? {
              ehEmployeeId: id(r.mapEhEmployeeId),
              lastOutcome: (r.lastOutcome as SyncOutcomeLabel | null) ?? null,
              externalId: id(r.externalId),
              linkedAt: r.linkedAt === null ? null : Number(r.linkedAt),
            }
          : null,
        approved: Boolean(r.approved),
        archived: Boolean(r.archived),
        ...(r.notIncluded ? { notIncluded: true as const } : {}),
        inTrial: Boolean(r.inTrial),
        trialOutcome: (r.trialOutcome as SyncOutcomeLabel | null) ?? null,
      })),
  };
}

/** A person's sync job, less its time: what the sweep queues. */
export type LinkJob = Pick<SyncJob, "ctUserId" | "reason">;

/**
 * Who on the Link list the sweep queues, each once per link stage save:
 * confirmed pairs that may link now, approved or not, Held or not; and new
 * hires on the list whose pack is approved but who were never attempted (#155).
 */
export function linksToQueue(list: LinkList): LinkJob[] {
  return list.people.flatMap((p): LinkJob[] => {
    if (!p.pending || p.pending.queued || p.notIncluded) return [];
    if (isConfirmedPair(p.pending, p.record)) return mayLink(list.state, p.inTrial) ? [{ ctUserId: p.ctUserId, reason: "link" }] : [];
    return p.pending.ehEmployeeId === null && p.approved && p.record === null ? [{ ctUserId: p.ctUserId, reason: "approval" }] : [];
  });
}

/** The confirmed pairs whose turn hasn't come. */
export function pairsWaitingTheirTurn(list: LinkList): number[] {
  return list.people.filter((p) => !p.notIncluded && isConfirmedPair(p.pending, p.record) && !mayLink(list.state, p.inTrial)).map((p) => p.ctUserId);
}

/** The Link list's counts, for the weekly digest. People known to be archived (#263) or left out by the admin (#312) aren't in any of them. */
export interface LinkListCounts {
  /** Every `pending_link` row. `/health` counts the same. */
  pending: number;
  /** New hires on the list whose onboarding pack isn't approved yet. Confirmed pairs don't wait for approval. */
  awaitingApproval: number;
  /** Confirmed pairs waiting for linking to be started. */
  awaitingStart: number;
  /** Confirmed pairs waiting for the trial to be released. */
  awaitingRelease: number;
}

export function linkCounts(list: LinkList): LinkListCounts {
  const people = list.people.filter((p) => !p.archived && !p.notIncluded);
  const onList = people.filter((p) => p.pending !== null);
  const waiting = pairsWaitingTheirTurn({ ...list, people }).length;
  return {
    pending: onList.length,
    awaitingApproval: onList.filter((p) => p.pending!.ehEmployeeId === null && !p.approved).length,
    awaitingStart: list.state === "not_started" ? waiting : 0,
    awaitingRelease: list.state === "trial" ? waiting : 0,
  };
}

export interface TrialProgress {
  linked: number;
  /** Tried and couldn't link: blocked, left out of the sync by choice, or every retry failed. */
  blocked: number;
  /** Not tried yet, or still retrying. */
  waiting: number;
}

/** A trial person's latest outcome that means their link was tried and not made. */
const COULD_NOT_LINK: readonly SyncOutcomeLabel[] = ["collision", "dead_letter", "excluded"];

/** How far the trial has got. Someone taken off the Link list, left out, or marked a new hire, before linking isn't counted. */
export function trialProgress(list: LinkList): TrialProgress {
  const progress: TrialProgress = { linked: 0, blocked: 0, waiting: 0 };
  for (const p of list.people) {
    if (!p.inTrial) continue;
    if (p.record?.linkedAt != null) progress.linked++;
    else if (p.notIncluded) continue;
    else if (!p.pending || p.pending.ehEmployeeId === null) continue;
    else if (p.trialOutcome !== null && COULD_NOT_LINK.includes(p.trialOutcome)) progress.blocked++;
    else progress.waiting++;
  }
  return progress;
}
