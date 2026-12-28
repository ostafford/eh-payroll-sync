/** A small Connecteam and EH holding made-up leave, behind the real clients. Change its fields to set a scene. */
import { LeaveConnecteamClient } from "../../src/leave/connecteam.js";
import { LeaveEhClient } from "../../src/leave/eh.js";
import type { Answer, Call } from "./leave-api.js";

export interface World {
  /** EH employees by ID, with their end date. */
  employees: Record<number, string | null>;
  /** EH balances by employee, then leave category. */
  ehBalance: Record<number, Record<number, number>>;
  leave: Array<{ employeeId: number; leaveCategoryId: number; fromDate: string; toDate: string; totalHours: number; hoursApplied: number; status: string }>;
  payRuns: Array<{ id: number; isFinalised: boolean; taken: Array<{ employeeId: number; leaveCategoryId: number; hours: number }> }>;
  /** Connecteam balances by policy type, then user. */
  shown: Record<string, Record<number, number>>;
  requests: Array<{ id: string; userId: number; policyTypeId: string; startDate: string; endDate: string; hours: number }>;
  /** Archived Connecteam users. Asking for their requests by ID fails for everyone asked for (seen live, 28 December 2026). */
  archived: number[];
  /** People whose Connecteam policy is in days, by policy type. */
  inDays: Record<string, number[]>;
  /** Answers a call instead of the world, when it returns something. */
  intercept: (call: Call) => Answer | undefined;
}

export function world(over: Partial<World> = {}): World {
  return {
    employees: { 501: null },
    ehBalance: { 501: { 701: 40, 704: 20 } },
    leave: [],
    payRuns: [],
    shown: { "type-annual": { 1001: 0 }, "type-personal": { 1001: 0 } },
    requests: [],
    archived: [],
    inDays: {},
    intercept: () => undefined,
    ...over,
  };
}

export function answerFrom(w: World): (call: Call) => Answer {
  return (call) => w.intercept(call) ?? (call.url.host === "api.connecteam.com" ? connecteam(w, call) : eh(w, call));
}

export function clients(w: World, fetchImpl: typeof fetch) {
  return {
    ct: new LeaveConnecteamClient({ apiKey: "ct", fetchImpl }),
    eh: new LeaveEhClient({ apiKey: "eh", businessId: "555", fetchImpl, paceMs: 0 }),
  };
}

function eh(w: World, { url }: Call): Answer {
  const path = url.pathname.split("/business/")[1]!.replace(/^\d+/, "");
  const query = url.searchParams.get("$filter") ?? "";
  const page = <T extends { id: number }>(rows: T[]) => {
    const [, op, id] = /Id (eq|gt) (\d+)/.exec(query) ?? [];
    return { body: rows.filter((r) => (op === "eq" ? r.id === Number(id) : op === "gt" ? r.id > Number(id) : true)).slice(0, 100) };
  };
  const [, employee, what] = /^\/employee\/(\d+)\/(\w+)$/.exec(path) ?? [];
  const [, payRunId] = /^\/payrun\/(\d+)\/leaveaccrued$/.exec(path) ?? [];

  if (path === "/employee/unstructured") return page(Object.entries(w.employees).map(([id, end]) => ({ id: Number(id), endDate: end && `${end}T00:00:00` })));
  if (path === "/payrun") return page(w.payRuns.map(({ id, isFinalised }) => ({ id, isFinalised })));
  if (payRunId) {
    const lines: Record<string, object[]> = {};
    for (const t of w.payRuns.find((p) => p.id === Number(payRunId))!.taken) {
      (lines[t.employeeId] ??= []).push({ leaveCategoryId: String(t.leaveCategoryId), amount: -t.hours, accrualType: "LeaveRequest" });
    }
    return { body: { payRunId: Number(payRunId), leave: lines } };
  }
  if (what === "leavebalances") {
    return { body: Object.entries(w.ehBalance[Number(employee)] ?? {}).map(([id, accruedAmount]) => ({ leaveCategoryId: Number(id), accruedAmount, unitType: "Hours" })) };
  }
  if (what === "leaverequest") {
    return page(w.leave.map((one, i) => ({ ...one, id: i + 1 })).filter((one) => one.employeeId === Number(employee)));
  }
  return { status: 404 };
}

function connecteam(w: World, { url, method, body }: Call): Answer {
  const users = url.searchParams.getAll("userIds").map(Number);
  const [, type, user] = /\/policy-types\/([^/]+)\/balances(?:\/(\d+))?$/.exec(url.pathname) ?? [];
  if (type && method === "PUT") {
    w.shown[type]![Number(user)] = (body as { balance: number }).balance;
    return { body: { data: {} } };
  }
  if (type) {
    const shown = Object.entries(w.shown[type] ?? {}).filter(([id]) => users.includes(Number(id)));
    return { body: { data: { balances: shown.map(([id, balance]) => ({ userId: Number(id), units: w.inDays[type]?.includes(Number(id)) ? "days" : "hours", balance })) } } };
  }
  if (url.pathname.endsWith("/requests")) {
    const from = url.searchParams.get("startDate")!;
    const to = url.searchParams.get("endDate")!;
    if (users.some((id) => w.archived.includes(id))) return { status: 400 };
    const rows = w.requests
      .filter((r) => (users.length === 0 || users.includes(r.userId)) && r.endDate >= from && r.startDate <= to)
      .map(({ hours, ...r }) => ({ ...r, status: "approved", duration: { units: "hours", amount: hours } }));
    return { body: { data: { requests: rows }, paging: { total: rows.length } } };
  }
  return { status: 404 };
}
