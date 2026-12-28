/**
 * The leave module's own tables, plus the one thing it reads from onboarding:
 * who is linked to which EH employee (`employee_map`, never written here).
 * IDs, times and outcomes only, never hours (ADR-0001). Raw SQL, because these
 * tables stay out of onboarding's schema.ts.
 */

/** Someone whose balances leave can refresh: they have a stored EH employee ID. */
export interface LeavePerson {
  ctUserId: number;
  ehEmployeeId: number;
  /** Their balances were set to 0 after their last day. */
  zeroed: boolean;
}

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

const PEOPLE = `SELECT m.ct_user_id AS ctUserId, m.eh_employee_id AS ehEmployeeId, p.zeroed_at AS zeroedAt
  FROM employee_map m LEFT JOIN leave_person p ON p.ct_user_id = m.ct_user_id
  WHERE m.eh_employee_id IS NOT NULL`;

/** Everyone linked, as SQL. The preview script runs the same query from outside the Worker. */
export const LEAVE_PEOPLE_SQL = `${PEOPLE} ORDER BY m.ct_user_id`;

export class LeaveStore {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async listPeople(): Promise<LeavePerson[]> {
    return toPeople((await this.#db.prepare(LEAVE_PEOPLE_SQL).all()).results);
  }

  /** The people named who are still linked. Lists go in as JSON: D1 takes at most 100 parameters. */
  async getPeople(ctUserIds: readonly number[]): Promise<LeavePerson[]> {
    const sql = `${PEOPLE} AND m.ct_user_id IN (SELECT value FROM json_each(?)) ORDER BY m.ct_user_id`;
    return toPeople((await this.#db.prepare(sql).bind(JSON.stringify(ctUserIds)).all()).results);
  }

  async findByEhEmployeeIds(ehEmployeeIds: readonly number[]): Promise<number[]> {
    const { results } = await this.#db
      .prepare("SELECT ct_user_id AS id FROM employee_map WHERE eh_employee_id IN (SELECT value FROM json_each(?)) ORDER BY ct_user_id")
      .bind(JSON.stringify(ehEmployeeIds.map(String)))
      .all<{ id: number }>();
    return results.map((r) => r.id);
  }

  async recordResults(records: readonly PersonRecord[], at: number): Promise<void> {
    if (records.length === 0) return;
    const insert = this.#db.prepare(
      `INSERT INTO leave_person (ct_user_id, refreshed_at, result, zeroed_at) VALUES (?1, ?2, ?3, CASE ?4 WHEN 1 THEN ?2 END)
       ON CONFLICT (ct_user_id) DO UPDATE SET refreshed_at = ?2, result = ?3,
         zeroed_at = CASE ?4 WHEN 1 THEN ?2 WHEN 0 THEN NULL ELSE zeroed_at END`,
    );
    await this.#db.batch(
      records.map((r) => insert.bind(r.ctUserId, at, r.result, r.zeroed === undefined ? null : Number(r.zeroed))),
    );
  }

  /**
   * True if this alert is ours to send now, in one step so two jobs can't both
   * get it. `windowMs` is how long before it may be sent again; null is never.
   */
  async claimAlert(key: string, windowMs: number | null, now: number): Promise<boolean> {
    const row = await this.#db
      .prepare(
        `INSERT INTO leave_alert (alert_key, alerted_at) VALUES (?1, ?2)
         ON CONFLICT (alert_key) DO UPDATE SET alerted_at = ?2 WHERE ?3 IS NOT NULL AND alerted_at <= ?2 - ?3
         RETURNING alert_key`,
      )
      .bind(key, now, windowMs)
      .first();
    return row !== null;
  }

  /** The send failed: let the next one try. */
  async releaseAlert(key: string): Promise<void> {
    await this.#db.prepare("DELETE FROM leave_alert WHERE alert_key = ?").bind(key).run();
  }
}

/** Rows of {@link LEAVE_PEOPLE_SQL}. A stored ID that isn't a whole number can't be an EH employee's, so it's left out. */
export function toPeople(rows: readonly unknown[]): LeavePerson[] {
  return (rows as Array<{ ctUserId: number; ehEmployeeId: string; zeroedAt: number | null }>)
    .map((r) => ({ ctUserId: r.ctUserId, ehEmployeeId: Number(r.ehEmployeeId), zeroed: r.zeroedAt !== null }))
    .filter((p) => Number.isSafeInteger(p.ehEmployeeId) && p.ehEmployeeId > 0);
}
