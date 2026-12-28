/**
 * Who leave balances are for, and how their last refresh went. Free of Workers
 * types, so the scripts can use it too.
 */

/** Someone whose balances leave can refresh: they have a stored EH employee ID. */
export interface LeavePerson {
  ctUserId: number;
  ehEmployeeId: number;
  /** Their balances were set to 0 after their last day. */
  zeroed: boolean;
}

/** Small enough that a job stays well inside Cloudflare's 15 minutes. */
export const PEOPLE_PER_JOB = 25;

/** How a person's last refresh went. */
export type PersonResult =
  /** Every mapped leave type was read, and written if it had changed. */
  | "ok"
  /** At least one mapped leave type was left alone: see the log for why. */
  | "partly_skipped"
  /** Past their last day. */
  | "left"
  /** EH has no employee with the stored ID. */
  | "not_in_eh"
  /** A read or write failed. */
  | "failed";

export interface PersonRecord {
  ctUserId: number;
  result: PersonResult;
  /** Set to say they have, or haven't, been set to 0 after leaving. Left out: as it was. */
  zeroed?: boolean;
}

/** Everyone linked, unsorted, for the store to narrow down. */
export const PEOPLE_SQL = `SELECT m.ct_user_id AS ctUserId, m.eh_employee_id AS ehEmployeeId, p.zeroed_at AS zeroedAt
  FROM employee_map m LEFT JOIN leave_person p ON p.ct_user_id = m.ct_user_id
  WHERE m.eh_employee_id IS NOT NULL`;

/** Everyone linked, as SQL. The preview script runs the same query from outside the Worker. */
export const LEAVE_PEOPLE_SQL = `${PEOPLE_SQL} ORDER BY m.ct_user_id`;

/** Rows of {@link LEAVE_PEOPLE_SQL}. A stored ID that isn't a whole number can't be an EH employee's, so it's left out. */
export function toPeople(rows: readonly unknown[]): LeavePerson[] {
  return (rows as Array<{ ctUserId: number; ehEmployeeId: string; zeroedAt: number | null }>)
    .map((r) => ({ ctUserId: r.ctUserId, ehEmployeeId: Number(r.ehEmployeeId), zeroed: r.zeroedAt !== null }))
    .filter((p) => Number.isSafeInteger(p.ehEmployeeId) && p.ehEmployeeId > 0);
}
