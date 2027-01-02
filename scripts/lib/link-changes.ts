/**
 * What the link stage writes on confirm (#154): the `pending_link` rows to add
 * or change, and the ones to take off the Link list. Pure - the caller runs the
 * SQL through the built config.
 */
import type { Baseline } from "../../src/sync/gateway.js";
import { LINKING_RELEASED_AT, LINKING_STARTED_AT } from "../../src/sync/linking.js";
import { noticeKindPrefix } from "../../src/sync/notices.js";
import type { LinkPendingRow } from "./link-list.js";

/** A row to add or change, with the Baseline taken at confirmation (#230) once the stage takes one. */
export interface LinkUpsert {
  ctUserId: number;
  ehEmployeeId: string | null;
  /** Null for "New hire, not this person". Absent when the stage takes no Baseline: the column isn't written. */
  baseline?: Baseline | null;
  /** The units picked Use Connecteam's in the Edit pop-up (#225); none is Keep EH's for every detail. */
  useConnecteam?: string[];
  /**
   * Link and replace External ID (#226): the EH External ID the admin saw,
   * or null to keep EH's. Absent when neither this run nor an earlier one
   * chose it: the column isn't written.
   */
  externalIdToReplace?: string | null;
}

/**
 * The admin's decision for one row shown on the screen: on the Link list (a
 * null `ehEmployeeId` is "New hire, not this person"), or off it.
 */
export type LinkDecision =
  | {
      ctUserId: number;
      onList: true;
      ehEmployeeId: string | null;
      /**
       * Picked in the Edit pop-up this run (#225): the units to take from
       * Connecteam, the rest keeping EH's. Present only once the admin picked,
       * so the pair's Baseline is taken again.
       */
      details?: { useConnecteam: string[] };
      /**
       * **Link and replace External ID** chosen (#226): the EH External ID
       * the admin saw, replaced at the link only if EH still holds it.
       */
      externalIdToReplace?: string;
    }
  | { ctUserId: number; onList: false };

export interface LinkChanges {
  upsert: LinkUpsert[];
  /** Connecteam user ids whose `pending_link` row goes. */
  remove: number[];
  /**
   * Pairs with a stored Baseline whose only change is the replace choice
   * (#226, #227): only `external_id_to_replace` is written. Their Baseline,
   * its Use Connecteam's picks and `confirmed_at` stay, so edits made since
   * are still sent at the link, as the screen's "chosen when confirmed" says.
   */
  replaceChoiceOnly: { ctUserId: number; externalIdToReplace: string | null }[];
}

export function linkChanges(existing: readonly LinkPendingRow[], decisions: readonly LinkDecision[]): LinkChanges {
  const now = new Map(existing.map((p) => [p.ctUserId, p.ehEmployeeId]));
  const replacing = new Map(existing.flatMap((p) => (p.externalIdToReplace ? [[p.ctUserId, p.externalIdToReplace] as const] : [])));
  const baselined = new Set(existing.flatMap((p) => (p.hasBaseline ? [p.ctUserId] : [])));
  const upsert: LinkUpsert[] = [];
  const remove: number[] = [];
  const replaceChoiceOnly: LinkChanges["replaceChoiceOnly"] = [];
  for (const d of decisions) {
    if (!d.onList) {
      if (now.has(d.ctUserId)) remove.push(d.ctUserId);
      continue;
    }
    // `has` first: a stored null ("New hire, not this person") is still a row.
    // Unchanged unless the admin picked in its Edit pop-up: its Baseline is
    // taken again (#225). A replace chosen or dropped (#226) on a pair with a
    // stored Baseline writes only that choice, keeping the Baseline (#227).
    const choice = d.ehEmployeeId === null ? undefined : d.externalIdToReplace;
    const sameReplace = replacing.get(d.ctUserId) === choice;
    const samePair = now.has(d.ctUserId) && now.get(d.ctUserId) === d.ehEmployeeId && !d.details;
    if (samePair && sameReplace) continue;
    if (samePair && d.ehEmployeeId !== null && baselined.has(d.ctUserId)) {
      replaceChoiceOnly.push({ ctUserId: d.ctUserId, externalIdToReplace: choice ?? null });
      continue;
    }
    upsert.push({
      ctUserId: d.ctUserId,
      ehEmployeeId: d.ehEmployeeId,
      ...(d.details ? { useConnecteam: d.details.useConnecteam } : {}),
      ...(choice !== undefined || replacing.has(d.ctUserId) ? { externalIdToReplace: choice ?? null } : {}),
    });
  }
  return { upsert, remove, replaceChoiceOnly };
}

/** Well under D1's 100 KB cap on one SQL statement. */
export const MAX_STATEMENT_CHARS = 50_000;

export const sqlText = (s: string | null): string => (s === null ? "NULL" : `'${s.replace(/'/g, "''")}'`);

/** The SQL for `wrangler d1 execute`, or null when there's nothing to write. */
export function pendingLinkSql(changes: LinkChanges, confirmedAt: number): string | null {
  const statements: string[] = [];
  if (changes.upsert.length) {
    const withBaseline = changes.upsert.some((r) => r.baseline !== undefined);
    const withReplace = changes.upsert.some((r) => r.externalIdToReplace !== undefined);
    const rows = changes.upsert.map((r) => {
      const baseline = withBaseline ? `, ${sqlText(r.baseline ? JSON.stringify(r.baseline) : null)}` : "";
      const replace = withReplace ? `, ${sqlText(r.externalIdToReplace ?? null)}` : "";
      return `(${r.ctUserId}, ${sqlText(r.ehEmployeeId)}, ${confirmedAt}${baseline}${replace})`;
    });
    const columns = ["ct_user_id", "eh_employee_id", "confirmed_at", ...(withBaseline ? ["baseline"] : []), ...(withReplace ? ["external_id_to_replace"] : [])];
    const updates = columns.slice(1).map((c) => `${c} = excluded.${c}`);
    const insert = (values: string[]) =>
      `INSERT INTO pending_link (${columns.join(", ")}) VALUES ${values.join(", ")} ON CONFLICT(ct_user_id) DO UPDATE SET ${updates.join(", ")};`;
    // D1 refuses a statement over 100 KB (SQLITE_TOOBIG), and each Baseline is
    // a few KB, so a big Link list is written as several INSERTs.
    let chunk: string[] = [];
    for (const row of rows) {
      if (chunk.length && insert([...chunk, row]).length > MAX_STATEMENT_CHARS) {
        statements.push(insert(chunk));
        chunk = [];
      }
      chunk.push(row);
    }
    statements.push(insert(chunk));
  }
  for (const r of changes.replaceChoiceOnly) {
    statements.push(`UPDATE pending_link SET external_id_to_replace = ${sqlText(r.externalIdToReplace)} WHERE ct_user_id = ${r.ctUserId};`);
  }
  if (changes.remove.length) statements.push(`DELETE FROM pending_link WHERE ct_user_id IN (${changes.remove.join(", ")});`);
  return statements.length ? statements.join("\n") : null;
}

/** What the admin left someone flagged and not linked as (#264), in `unlinked_user`. */
export type UnlinkedDecision = "undecided" | "dont_link";

/**
 * The SQL that records these people as `decision` (#264), or null for none.
 * The sync holds the undecided on approval. The ids go as one JSON value, so
 * a long list stays a short statement.
 */
export function saveUnlinkedSql(decision: UnlinkedDecision, ctUserIds: readonly number[], at: number): string | null {
  if (!ctUserIds.length) return null;
  return (
    `INSERT INTO unlinked_user (ct_user_id, decision, saved_at) SELECT value, '${decision}', ${at} FROM json_each('[${ctUserIds.join(",")}]') WHERE true ` +
    "ON CONFLICT(ct_user_id) DO UPDATE SET decision = excluded.decision, saved_at = excluded.saved_at;"
  );
}

/** The SQL that forgets these people were ever unlinked, now linked or a new hire (#264), or null for none. */
export function clearUnlinkedSql(ctUserIds: readonly number[]): string | null {
  if (!ctUserIds.length) return null;
  return `DELETE FROM unlinked_user WHERE ct_user_id IN (SELECT value FROM json_each('[${ctUserIds.join(",")}]'));`;
}

/**
 * The SQL that clears the sweep's queued marker on the pairs just saved
 * (#229), or null for none: `pending_link.queued_at` is "cleared when the
 * link is confirmed again". The sweep queues a never-synced pair once its
 * turn comes, and once only; one blocked at that link keeps the marker, so without this a pair
 * fixed by a re-run would wait for the person's next profile edit. One IN
 * list, so a long Link list stays one statement.
 */
export function requeueLinksSql(ctUserIds: readonly number[]): string | null {
  if (!ctUserIds.length) return null;
  return `UPDATE pending_link SET queued_at = NULL WHERE queued_at IS NOT NULL AND ct_user_id IN (${ctUserIds.join(", ")});`;
}

/**
 * The SQL that has the sweep see these people's approval again (#258), or
 * null for none: ones who were a confirmed pair and are now marked a new
 * hire. An approval or an edit that came while they waited their turn did
 * nothing, and nothing else would bring it back. With their approved
 * assignment forgotten, the next sweep finds it as just approved. Someone not
 * approved yet is untouched. Also for a pair now left undecided (#264), whom
 * that approval then holds. Never for one only taken off the list: nobody has
 * said they aren't in EH, and a sync could create them a second time.
 */
export function sweepAgainSql(ctUserIds: readonly number[]): string | null {
  if (!ctUserIds.length) return null;
  return `DELETE FROM onboarding_state WHERE status = 'completed' AND ct_user_id IN (${ctUserIds.join(", ")});`;
}

/**
 * The SQL that releases the Can't-link alert claims of the pairs just saved
 * (#227), or null for none. A claim is held for a week, so without this a
 * re-run that still blocks (say, after the admin fixed the other record in
 * EH and changed nothing on the list) would stay silent. A 0 claim reads as
 * never sent.
 *
 * One GLOB on the kind, then the user id (between the kind's prefix and the
 * next `:`) checked against one IN list: D1 caps an expression's depth at
 * 100, so one OR per pair fails at about 99 pairs. GLOB, not LIKE: the `_`
 * in `link_blocked` is a LIKE wildcard. The ids are quoted, as `substr`
 * returns text.
 */
export function clearLinkBlockedSql(ctUserIds: readonly number[], at: number): string | null {
  if (!ctUserIds.length) return null;
  const prefix = noticeKindPrefix("link_blocked");
  const from = prefix.length + 1;
  const ids = ctUserIds.map((id) => sqlText(String(id))).join(", ");
  return (
    `UPDATE sync_meta SET num = 0, updated_at = ${at} WHERE num > 0 AND key GLOB ${sqlText(`${prefix}*`)} ` +
    `AND substr(key, ${from}, instr(substr(key, ${from}), ':') - 1) IN (${ids});`
  );
}

export const setMarkerSql = (key: string, at: number): string =>
  `INSERT INTO sync_meta (key, num, updated_at) VALUES ('${key}', ${at}, ${at}) ON CONFLICT(key) DO UPDATE SET num = excluded.num, updated_at = excluded.updated_at;`;

/**
 * Lets the sweep queue the pairs that waited. A waiting pair is marked queued
 * when their pack is approved, though that job ends without linking them, so
 * the marker is cleared once their turn comes. A trial pair was already tried.
 */
const REQUEUE_WAITING_SQL =
  "UPDATE pending_link SET queued_at = NULL WHERE queued_at IS NOT NULL AND eh_employee_id IS NOT NULL AND ct_user_id NOT IN (SELECT ct_user_id FROM link_trial);";

/**
 * The SQL that starts linking (#258) with these trial pairs. The state goes
 * last: a script cut off before it leaves linking not started, and never a
 * started trial with pairs missing.
 */
export function startTrialSql(trialUserIds: readonly number[], at: number): string {
  const rows = trialUserIds.map((id) => `(${id}, (SELECT COALESCE(MAX(id), 0) FROM sync_log))`);
  return [
    "DELETE FROM link_trial;",
    REQUEUE_WAITING_SQL,
    `INSERT INTO link_trial (ct_user_id, after_log_id) VALUES ${rows.join(", ")};`,
    setMarkerSql(LINKING_STARTED_AT, at),
  ].join("\n");
}

/** The SQL that releases every confirmed pair, now and in later saves (#258). */
export function releaseLinkingSql(at: number): string {
  return [REQUEUE_WAITING_SQL, setMarkerSql(LINKING_RELEASED_AT, at)].join("\n");
}
