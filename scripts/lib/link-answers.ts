/**
 * The link stage's answers, saved as each is given (#311), in `link_answer`.
 * The sync never reads them: they only bring the admin back to where they
 * stopped. Finishing the stage puts them on the Link list and clears them.
 * Ids and choices only, never a name or a detail's value (ADR-0001).
 */
import { sqlText } from "./link-changes.js";

export interface LinkAnswer {
  ctUserId: number;
  answer: "link" | "new_hire" | "dont_link";
  /** The EH employee, for a link. */
  ehEmployeeId: string | null;
  /** The EH External ID the admin chose to replace (#226), "" to keep EH's, or null when they didn't choose. */
  externalIdToReplace: string | null;
  /** The details picked Use Connecteam's, by name, or null when none was picked either way. */
  useConnecteam: readonly string[] | null;
}

/** `sync_meta` key: when the link stage was first finished with everyone not found asked about (epoch ms). */
export const LINK_LIST_DONE_AT = "link_list_done_at";

/** One row: whether the list is done, and every answer as JSON. */
export const LINK_ANSWERS_SQL =
  `SELECT COALESCE((SELECT num FROM sync_meta WHERE key = '${LINK_LIST_DONE_AT}'), 0) AS doneAt, ` +
  "(SELECT json_group_array(json_object('ctUserId', ct_user_id, 'answer', answer, 'ehEmployeeId', eh_employee_id, " +
  "'externalIdToReplace', external_id_to_replace, 'useConnecteam', json(use_connecteam))) FROM link_answer) AS answers";

/** Parse the row {@link LINK_ANSWERS_SQL} returns. */
export function parseLinkAnswers(rows: readonly unknown[]): { listDone: boolean; answers: LinkAnswer[] } {
  const row = rows[0] as { doneAt?: number; answers?: string } | undefined;
  return { listDone: Number(row?.doneAt ?? 0) > 0, answers: JSON.parse(row?.answers ?? "[]") as LinkAnswer[] };
}

/** The SQL that takes the saved answers from `before` to `now`, or null when they're the same. */
export function saveAnswersSql(before: readonly LinkAnswer[], now: readonly LinkAnswer[], at: number): string | null {
  const key = (a: LinkAnswer) => JSON.stringify([a.ctUserId, a.answer, a.ehEmployeeId, a.externalIdToReplace, a.useConnecteam]);
  const had = new Set(before.map(key));
  const given = new Set(now.map((a) => a.ctUserId));
  const gone = before.filter((a) => !given.has(a.ctUserId)).map((a) => a.ctUserId);
  const statements = now
    .filter((a) => !had.has(key(a)))
    .map((a) => {
      const picks = a.useConnecteam === null ? null : JSON.stringify(a.useConnecteam);
      return (
        "INSERT OR REPLACE INTO link_answer (ct_user_id, answer, eh_employee_id, external_id_to_replace, use_connecteam, saved_at) " +
        `VALUES (${a.ctUserId}, '${a.answer}', ${sqlText(a.ehEmployeeId)}, ${sqlText(a.externalIdToReplace)}, ${sqlText(picks)}, ${at});`
      );
    });
  if (gone.length) statements.push(`DELETE FROM link_answer WHERE ct_user_id IN (${gone.join(", ")});`);
  return statements.length ? statements.join("\n") : null;
}

/** The SQL that forgets every saved answer, once they're on the Link list. */
export const CLEAR_ANSWERS_SQL = "DELETE FROM link_answer;";
