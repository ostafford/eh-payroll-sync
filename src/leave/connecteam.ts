/**
 * What the leave module reads from Connecteam's time off, and the one thing it
 * writes: a balance. Every method returns a Result, and a list is complete or
 * it's a failure. Checked live by the time off repo (December 2026).
 *
 * It gives way to onboarding, which shares the account's limits: with 40 calls
 * left in the minute it waits for the next one, and with 25% of the day left it
 * pauses. Each job finds that out from its first answer. Onboarding itself carries on to 20 and 200.
 */
import { callApi, failed, sleep, type ApiCall, type Result } from "./http.js";
import { list, number, object, oneOf, orNull, string } from "./read-fields.js";

export interface CtBalance {
  userId: number;
  /** Null when their policy is in days. */
  hours: number | null;
}

/** A time-off request a manager approved in Connecteam. Dates are `YYYY-MM-DD`, both inclusive. */
export interface ApprovedRequest {
  id: string;
  userId: number;
  /** May name a policy type that has since been deleted. */
  policyTypeId: string;
  startDate: string;
  endDate: string;
  /** What Connecteam took off the balance. Null when it doesn't say, or says it in days. */
  hours: number | null;
}

export interface PolicyType {
  id: string;
  name: string;
  /** `unit` is `hours` or `days`; `accrualType` is `fixed`, `hourly` or `unlimited`. */
  policies: Array<{ id: string; name: string; unit: string; accrualType: string }>;
}

export interface LeaveConnecteamConfig {
  apiKey: string;
  /** No call starts after this (epoch ms). */
  giveUpAt?: number;
  fetchImpl?: typeof fetch;
}

const BASE = "https://api.connecteam.com/time-off/v1";
/** Connecteam's largest page here. */
const PAGE = 100;
/** Rows each page repeats from the one before: requests on the same day swap places between identical calls. */
const PAGE_OVERLAP = 10;
const MINUTE_RESERVE = 40;
const DAY_RESERVE = 0.25;

interface Limits {
  minuteLeft: number;
  minuteResetsAt: number;
  dayLeft: number;
  dayLimit: number;
  dayResetsAt: number;
}

export class LeaveConnecteamClient {
  readonly #config: LeaveConnecteamConfig;
  /** From the latest answer. Only this job's calls and what others had used by then: enough, as leave runs one job at a time. */
  #limits: Limits | null = null;

  constructor(config: LeaveConnecteamConfig) {
    this.#config = config;
  }

  listPolicyTypes(): Promise<Result<PolicyType[]>> {
    return this.#call({ method: "GET", path: "/policy-types", read: (body) => list(data(body), "policyTypes").map(readPolicyType) });
  }

  /** Anyone not on the policy type is left out. It doesn't page: Connecteam's order isn't fixed, so a page could miss someone. */
  async listBalances(policyTypeId: string, userIds: readonly number[]): Promise<Result<CtBalance[]>> {
    const balances: CtBalance[] = [];
    for (let from = 0; from < userIds.length; from += PAGE) {
      const query = new URLSearchParams({ limit: String(PAGE) });
      for (const id of userIds.slice(from, from + PAGE)) query.append("userIds", String(id));
      const page = await this.#call({
        method: "GET",
        path: `${balancesPath(policyTypeId)}?${query}`,
        read: (body) => list(data(body), "balances").map(readBalance),
      });
      if (page.outcome !== "ok") return page;
      balances.push(...page.data);
    }
    return { outcome: "ok", data: balances };
  }

  /**
   * Everyone's approved requests that overlap the dates, which can be at most
   * 364 days apart. Not by user: naming one archived user gets a 400 for all of
   * them (seen live, 28 December 2026).
   */
  async listApprovedRequests(dates: { from: string; to: string }): Promise<Result<ApprovedRequest[]>> {
    const requests = new Map<string, ApprovedRequest>();
    for (let offset = 0; ; offset += PAGE - PAGE_OVERLAP) {
      const query = new URLSearchParams({
        startDate: dates.from,
        endDate: dates.to,
        statuses: "approved",
        limit: String(PAGE),
        offset: String(offset),
      });
      const page = await this.#call({
        method: "GET",
        path: `/requests?${query}`,
        read: (body) => ({
          rows: list(data(body), "requests").map(readRequest),
          total: number(object(object(body, "body").paging, "paging"), "total"),
        }),
      });
      if (page.outcome !== "ok") return page;
      const { rows, total } = page.data;
      for (const row of rows) requests.set(row.id, row);
      if (rows.length === PAGE && offset + PAGE < total) continue;
      if (requests.size !== total) return failed(200, "Connecteam's list changed while it was being read");
      return { outcome: "ok", data: [...requests.values()] };
    }
  }

  /** Overwrites the balance, so it's safe to repeat. */
  async setBalance(policyTypeId: string, userId: number, hours: number): Promise<Result<null>> {
    if (!Number.isFinite(hours) || hours < 0) throw new Error("not a balance: nothing sent");
    return this.#call({
      method: "PUT",
      path: `${balancesPath(policyTypeId)}/${userId}`,
      body: { balance: hours },
      read: () => null,
    });
  }

  /** Waits, pauses or gives up to leave calls for onboarding. Also for leave's calls that go through onboarding's client. */
  async giveWay(): Promise<Result<null>> {
    const now = Date.now();
    const limits = this.#limits;
    if (limits && limits.dayLeft <= limits.dayLimit * DAY_RESERVE && now < limits.dayResetsAt) return { outcome: "paused" };
    const wait = limits && limits.minuteLeft <= MINUTE_RESERVE ? Math.max(0, limits.minuteResetsAt - now) : 0;
    if (now + wait >= (this.#config.giveUpAt ?? Infinity)) return failed(null, "ran out of time");
    if (wait > 0) await sleep(wait);
    return { outcome: "ok", data: null };
  }

  async #call<T>(call: Pick<ApiCall<T>, "method" | "body" | "read"> & { path: string }): Promise<Result<T>> {
    const room = await this.giveWay();
    if (room.outcome !== "ok") return room;
    const { path, ...rest } = call;
    return callApi({
      ...rest,
      system: "Connecteam",
      url: `${BASE}${path}`,
      headers: { "x-api-key": this.#config.apiKey },
      onAnswer: (headers) => {
        this.#limits = readLimits(headers) ?? this.#limits;
      },
      fetchImpl: this.#config.fetchImpl ?? fetch,
    });
  }
}

/** Error responses mostly come without these. */
function readLimits(headers: Headers): Limits | null {
  const read = (name: string) => Number.parseFloat(headers.get(`x-ratelimit-${name}`) ?? "");
  const limits = {
    minuteLeft: read("minute-remaining"),
    minuteResetsAt: read("minute-reset") * 1000,
    dayLeft: read("day-remaining"),
    dayLimit: read("day-limit"),
    dayResetsAt: read("day-reset") * 1000,
  };
  return Object.values(limits).every(Number.isFinite) ? limits : null;
}

function balancesPath(policyTypeId: string): string {
  return `/policy-types/${encodeURIComponent(policyTypeId)}/balances`;
}

function data(body: unknown) {
  return object(object(body, "body").data, "data");
}

function readPolicyType(value: unknown): PolicyType {
  const from = object(value, "policyType");
  return {
    id: string(from, "id"),
    name: string(from, "name"),
    policies: list(from, "policies").map((one) => {
      const policy = object(one, "policy");
      return {
        id: string(policy, "id"),
        name: string(policy, "name"),
        unit: string(policy, "unit"),
        accrualType: string(policy, "accrualType"),
      };
    }),
  };
}

function readBalance(value: unknown): CtBalance {
  const from = object(value, "balance");
  return { userId: number(from, "userId"), hours: string(from, "units") === "hours" ? number(from, "balance") : null };
}

function readRequest(value: unknown): ApprovedRequest {
  const from = object(value, "request");
  oneOf(from, "status", ["approved"]);
  const duration = orNull(from, "duration", (parent, name) => object(parent[name], name));
  return {
    id: string(from, "id"),
    userId: number(from, "userId"),
    policyTypeId: string(from, "policyTypeId"),
    startDate: string(from, "startDate"),
    endDate: string(from, "endDate"),
    hours: duration && string(duration, "units") === "hours" ? number(duration, "amount") : null,
  };
}
