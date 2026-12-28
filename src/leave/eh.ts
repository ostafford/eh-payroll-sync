/**
 * What the leave module reads from EH Payroll. It never writes there. Every
 * method returns a Result, and a list is complete or it's a failure.
 *
 * Checked live by the time off repo (December 2026) and here (28 December 2026):
 *  - GET /employee/{id}/leavebalances: `accruedAmount` still holds approved leave
 *    until its pay run is finalised, with or without `asAtDate`, so that's left out
 *  - GET /employee/{id}/leaverequest: one person's leave, in every status. The
 *    list for the whole business leaves some out
 *  - GET /payrun: a filter on `isFinalised` gives a 500, so they're picked out here
 *  - GET /payrun/{id}/leaveaccrued?includeLeaveTaken=true
 *  - GET /employee/unstructured with `$select`; a `$filter` naming 25 IDs gives a 500
 */
import { callApi, failed, sleep, type Result } from "./http.js";
import { boolean, list, number, object, oneOf, orNull, string, unexpected, type Fields } from "./read-fields.js";

export interface LeaveBalance {
  leaveCategoryId: number;
  /** EH's Leave balance: Committed leave is still in it. */
  ehBalance: number;
  /** False for a balance kept in days or weeks, which can't be mirrored. */
  inHours: boolean;
}

/** An approved EH leave record. Dates are `YYYY-MM-DD`, both inclusive. */
export interface ApprovedLeave {
  leaveCategoryId: number;
  fromDate: string;
  toDate: string;
  totalHours: number;
  /** Hours in a pay run, even one that's only a draft. */
  hoursApplied: number;
}

/** Approved leave in a pay run that isn't finalised. */
export interface PayRunLeave {
  employeeId: number;
  leaveCategoryId: number;
  hours: number;
}

export interface LeaveCategory {
  id: number;
  name: string;
  unit: "Hours" | "Days" | "Weeks";
  /** EH keeps no balance for it. */
  untracked: boolean;
}

export interface LeaveEhConfig {
  apiKey: string;
  businessId: string;
  /** No call starts after this (epoch ms). */
  giveUpAt?: number;
  /** Time between calls. Only tests change it. */
  paceMs?: number;
  fetchImpl?: typeof fetch;
}

const BASE = "https://api.yourpayroll.com.au/api/v2/business";
/** EH's largest page. */
const PAGE = 100;
/** Two calls a second. EH allows the key 5, and onboarding shares it. */
const PACE_MS = 500;
const UNITS = ["Hours", "Days", "Weeks"] as const;

export class LeaveEhClient {
  readonly #config: LeaveEhConfig;
  readonly #paceMs: number;
  #nextTurn: number;

  constructor(config: LeaveEhConfig) {
    this.#config = config;
    this.#paceMs = config.paceMs ?? PACE_MS;
    // The first call waits too: the job before this one may have only just made its last.
    this.#nextTurn = Date.now() + this.#paceMs;
  }

  getBalances(employeeId: number): Promise<Result<LeaveBalance[]>> {
    return this.#get(`/employee/${employeeId}/leavebalances`, {}, (body) => rows(body).map(readBalance));
  }

  async listApprovedLeave(employeeId: number): Promise<Result<ApprovedLeave[]>> {
    const found = await this.#list(`/employee/${employeeId}/leaverequest`, readLeave);
    if (found.outcome !== "ok") return found;
    return { outcome: "ok", data: found.data.filter((one) => one.status === "Approved").map((one) => one.leave) };
  }

  /** For every employee: EH only lists it by pay run. */
  async listUnfinalisedPayRunLeave(): Promise<Result<PayRunLeave[]>> {
    const payRuns = await this.#list("/payrun", readPayRun);
    if (payRuns.outcome !== "ok") return payRuns;
    const leave: PayRunLeave[] = [];
    for (const { id } of payRuns.data.filter((one) => !one.isFinalised)) {
      const found = await this.#get(`/payrun/${id}/leaveaccrued`, { includeLeaveTaken: "true" }, readPayRunLeave);
      if (found.outcome !== "ok") return found;
      leave.push(...found.data);
    }
    return { outcome: "ok", data: leave };
  }

  /** Each employee's end date (null: none), by EH employee ID. Anyone EH doesn't have is left out. */
  async getEndDates(employeeIds: readonly number[]): Promise<Result<Map<number, string | null>>> {
    const select = { $select: "Id,EndDate" }; // Without it EH sends the whole record, tax and bank details included.
    const [only] = employeeIds;
    const found =
      employeeIds.length === 1
        ? await this.#get("/employee/unstructured", { ...select, $filter: `Id eq ${only}` }, (body) => rows(body).map(readEndDate))
        : await this.#list("/employee/unstructured", readEndDate, select);
    if (found.outcome !== "ok") return found;
    const wanted = new Set(employeeIds);
    return { outcome: "ok", data: new Map(found.data.filter((e) => wanted.has(e.id)).map((e) => [e.id, e.endDate])) };
  }

  /** Anyone's EH employee ID, for the setup check to try the other reads with. Null when EH has nobody. */
  anyEmployeeId(): Promise<Result<number | null>> {
    return this.#get("/employee/unstructured", { $select: "Id,EndDate", $top: "1" }, (body) => rows(body).map(readEndDate)[0]?.id ?? null);
  }

  listCategories(): Promise<Result<LeaveCategory[]>> {
    return this.#list("/leavecategory", readCategory);
  }

  /** Each page starts after the last ID of the one before, so rows that come or go can't push one across a page break. */
  async #list<T extends { id: number }>(path: string, read: (row: unknown) => T, query: Record<string, string> = {}): Promise<Result<T[]>> {
    const items: T[] = [];
    for (let lastId = 0; ; ) {
      const after: Record<string, string> = lastId > 0 ? { $filter: `Id gt ${lastId}` } : {};
      const page = await this.#get(path, { ...query, $orderby: "Id", $top: String(PAGE), ...after }, (body) => rows(body).map(read));
      if (page.outcome !== "ok") return page;
      for (const item of page.data) {
        if (item.id <= lastId) return failed(200, "EH's list wasn't in ID order");
        lastId = item.id;
        items.push(item);
      }
      if (page.data.length < PAGE) return { outcome: "ok", data: items };
    }
  }

  async #get<T>(path: string, query: Record<string, string>, read: (body: unknown) => T): Promise<Result<T>> {
    const turn = Math.max(Date.now(), this.#nextTurn);
    if (turn >= (this.#config.giveUpAt ?? Infinity)) return failed(null, "ran out of time");
    this.#nextTurn = turn + this.#paceMs;
    await sleep(turn - Date.now());

    const params = new URLSearchParams(query).toString();
    return callApi({
      system: "EH",
      method: "GET",
      url: `${BASE}/${encodeURIComponent(this.#config.businessId)}${path}${params && `?${params}`}`,
      headers: { authorization: `Basic ${btoa(`${this.#config.apiKey}:`)}` },
      read,
      fetchImpl: this.#config.fetchImpl ?? fetch,
    });
  }
}

function rows(body: unknown): unknown[] {
  if (!Array.isArray(body)) throw unexpected("list");
  return body;
}

function readBalance(value: unknown): LeaveBalance {
  const from = object(value, "leaveBalance");
  return {
    leaveCategoryId: number(from, "leaveCategoryId"),
    ehBalance: number(from, "accruedAmount"),
    inHours: oneOf(from, "unitType", UNITS) === "Hours",
  };
}

function readLeave(value: unknown) {
  const from = object(value, "leaveRecord");
  const leave: ApprovedLeave = {
    leaveCategoryId: number(from, "leaveCategoryId"),
    fromDate: date(from, "fromDate"),
    toDate: date(from, "toDate"),
    totalHours: number(from, "totalHours"),
    hoursApplied: number(from, "hoursApplied"),
  };
  // Only the statuses seen live. A new one fails the read, rather than being taken for leave that isn't approved.
  return { id: number(from, "id"), status: oneOf(from, "status", ["Approved", "Pending", "Rejected", "Cancelled"]), leave };
}

function readPayRun(value: unknown) {
  const from = object(value, "payRun");
  return { id: number(from, "id"), isFinalised: boolean(from, "isFinalised") };
}

/** Only `LeaveRequest` lines come from an approved leave record. The others are accruals, and leave payroll typed in. */
function readPayRunLeave(value: unknown): PayRunLeave[] {
  const byEmployee = object(object(value, "payRunLeave").leave, "leave");
  return Object.keys(byEmployee).flatMap((employeeId) =>
    list(byEmployee, employeeId)
      .map((line) => object(line, "leaveLine"))
      .filter((line) => string(line, "accrualType") === "LeaveRequest")
      .map((line) => ({
        employeeId: textId(employeeId, "employeeId"),
        leaveCategoryId: textId(line.leaveCategoryId, "leaveCategoryId"),
        hours: -number(line, "amount"), // Leave taken is negative in EH.
      })),
  );
}

function readEndDate(value: unknown): { id: number; endDate: string | null } {
  const from = object(value, "employee");
  return { id: number(from, "id"), endDate: orNull(from, "endDate", date) };
}

function readCategory(value: unknown): LeaveCategory {
  const from = object(value, "leaveCategory");
  return {
    id: number(from, "id"),
    name: string(from, "name"),
    unit: oneOf(from, "leaveUnitType", UNITS),
    untracked: boolean(from, "isBalanceUntracked"),
  };
}

/** EH sends dates as `2027-01-18T00:00:00`, with no time zone. */
function date(from: Fields, name: string): string {
  const found = /^\d{4}-\d\d-\d\d(?=T|$)/.exec(string(from, name));
  if (!found) throw unexpected(name);
  return found[0];
}

/** Pay run leave gives its IDs as text. */
function textId(value: unknown, name: string): number {
  const found = Number(value);
  if (!Number.isInteger(found) || found <= 0) throw unexpected(name);
  return found;
}
