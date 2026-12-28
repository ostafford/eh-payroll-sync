import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { perthDate, planBalances, refreshGroup } from "../src/leave/refresh.js";
import type { LeavePerson } from "../src/leave/people.js";
import { fakeApi } from "./support/leave-api.js";
import { answerFrom, clients, world, type World } from "./support/leave-world.js";

const TYPES = [
  { name: "Annual Leave", policyTypeId: "type-annual", leaveCategoryId: 701 },
  { name: "Sick Leave", policyTypeId: "type-personal", leaveCategoryId: 704 },
];
/** 10 January 2027, 8 am in Perth. */
const NOW = Date.parse("2027-01-10T00:00:00Z");
const JANE: LeavePerson = { ctUserId: 1001, ehEmployeeId: 501, zeroed: false };
const SAM: LeavePerson = { ctUserId: 1002, ehEmployeeId: 502, zeroed: false };
const both = (over: Partial<World> = {}) =>
  world({
    employees: { 501: null, 502: null },
    ehBalance: { 501: { 701: 40, 704: 20 }, 502: { 701: 10, 704: 5 } },
    shown: { "type-annual": { 1001: 0, 1002: 0 }, "type-personal": { 1001: 0, 1002: 0 } },
    ...over,
  });
const committed = { employeeId: 501, leaveCategoryId: 701, fromDate: "2027-02-01", toDate: "2027-02-01", totalHours: 7.6, hoursApplied: 0, status: "Approved" };
const request = { id: "r-1", userId: 1001, policyTypeId: "type-annual", startDate: "2027-03-01", endDate: "2027-03-01", hours: 7.6 };

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

async function refresh(w: World, people: LeavePerson[] = [JANE], mode: "on" | "preview" = "on") {
  const api = fakeApi(answerFrom(w));
  const work = refreshGroup(people, { ...clients(w, api.fetchImpl), types: TYPES, now: NOW }, mode);
  await vi.runAllTimersAsync();
  const writes = api.calls.filter((c) => c.method !== "GET");
  return { ...(await work), calls: api.calls, writes };
}

describe("refreshGroup", () => {
  it("sets each mapped balance to EH's less what's committed", async () => {
    const w = world({ leave: [committed] });
    const done = await refresh(w);
    expect(w.shown).toEqual({ "type-annual": { 1001: 32.4 }, "type-personal": { 1001: 20 } });
    expect(done).toMatchObject({ status: "done", records: [{ ctUserId: 1001, result: "ok" }] });
  });

  it("isn't stopped by someone archived in Connecteam", async () => {
    const done = await refresh(both({ archived: [1002], requests: [request] }), [JANE, SAM]);
    expect(done.status).toBe("done");
    expect(done.records.map((r) => r.result)).toEqual(["ok", "ok"]);
  });

  it("takes off only the person's own requests", async () => {
    const w = both({ requests: [{ ...request, userId: 9999 }] });
    const done = await refresh(w, [JANE, SAM]);
    expect(w.shown["type-annual"]).toEqual({ 1001: 40, 1002: 10 });
    expect(done.notInEh).toEqual([]);
  });

  it("writes only what changed, so a repeat writes nothing", async () => {
    const w = world({ shown: { "type-annual": { 1001: 40 }, "type-personal": { 1001: 19.996 } } });
    expect((await refresh(w)).writes).toEqual([]);
  });

  it("holds steady while a pay run is a draft, is deleted, or is finalised", async () => {
    const draft = world({
      leave: [{ ...committed, hoursApplied: 7.6 }],
      payRuns: [{ id: 1, isFinalised: false, taken: [{ employeeId: 501, leaveCategoryId: 701, hours: 7.6 }] }],
    });
    await refresh(draft);
    expect(draft.shown["type-annual"]![1001]).toBe(32.4);

    draft.payRuns[0]!.isFinalised = true;
    draft.ehBalance[501]![701] = 32.4;
    expect((await refresh(draft)).writes).toEqual([]);
  });

  it("only ever takes off a person's own leave", async () => {
    const w = both({ leave: [committed], payRuns: [{ id: 1, isFinalised: false, taken: [{ employeeId: 501, leaveCategoryId: 701, hours: 3 }] }], requests: [request] });
    await refresh(w, [JANE, SAM]);
    expect(w.shown["type-annual"]).toEqual({ 1001: 21.8, 1002: 10 });
  });

  it("reads Connecteam's requests last, right before it writes", async () => {
    const { calls } = await refresh(world());
    const firstWrite = calls.findIndex((c) => c.method === "PUT");
    expect(calls[firstWrite - 1]!.url.pathname).toBe("/time-off/v1/requests");
  });

  it("reads pay runs after leave records and balances after both, so a change in between can't show too many hours", async () => {
    const paths = (await refresh(world())).calls.map((c) => c.url.pathname);
    const at = (end: string) => paths.findIndex((p) => p.endsWith(end));
    expect(at("/leaverequest")).toBeLessThan(at("/payrun"));
    expect(at("/payrun")).toBeLessThan(at("/leavebalances"));
  });

  it("takes off a request approved in Connecteam by mistake, and reports it", async () => {
    const w = world({ requests: [request] });
    const done = await refresh(w);
    expect(w.shown["type-annual"]![1001]).toBe(32.4);
    expect(done.notInEh).toEqual([{ ...request, hours: 7.6 }]);
  });
});

describe("preview", () => {
  it("never writes, and counts what it would have", async () => {
    const done = await refresh(both({ employees: { 501: null, 502: "2027-01-09" }, requests: [request] }), [JANE, SAM], "preview");
    expect(done.writes).toEqual([]);
    expect(done).toMatchObject({ status: "done", counts: { changed: 2, unchanged: 2, written: 0 } });
  });

  it("doesn't mark a leaver as set to 0, or turning leave on would skip them", async () => {
    const done = await refresh(world({ employees: { 501: "2027-01-09" }, shown: { "type-annual": { 1001: 9 }, "type-personal": { 1001: 9 } } }), [JANE], "preview");
    expect(done.records).toEqual([{ ctUserId: 1001, result: "left" }]);
  });
});

describe("a leave type that can't be worked out is left alone, never set to 0", () => {
  it.each([
    ["EH has no balance for it", { ehBalance: { 501: { 701: 40 } } }, "no_eh_balance"],
    ["the person isn't on the Connecteam policy", { shown: { "type-annual": { 1001: 0 }, "type-personal": {} } }, "not_on_policy"],
  ])("%s", async (_, over, reason) => {
    const w = world(over);
    const done = await refresh(w);
    expect(done.writes.map((c) => c.url.pathname)).toEqual(["/time-off/v1/policy-types/type-annual/balances/1001"]);
    expect(done).toMatchObject({ status: "done", records: [{ result: "partly_skipped" }], counts: { skipped: { [reason]: 1 } } });
  });

  it("a Connecteam policy in days, without stopping anyone else", async () => {
    const w = both({ inDays: { "type-annual": [1001] } });
    const done = await refresh(w, [JANE, SAM]);
    expect(w.shown).toEqual({ "type-annual": { 1001: 0, 1002: 10 }, "type-personal": { 1001: 20, 1002: 5 } });
    expect(done.records.map((r) => r.result)).toEqual(["partly_skipped", "ok"]);
    expect(done.counts.skipped).toEqual({ connecteam_balance_not_in_hours: 1 });
  });

  it("someone EH doesn't have", async () => {
    const done = await refresh(both({ employees: { 502: null } }), [JANE, SAM]);
    expect(done.records).toEqual([{ ctUserId: 1001, result: "not_in_eh" }, { ctUserId: 1002, result: "ok" }]);
    expect(done.writes.every((c) => c.url.pathname.endsWith("/1002"))).toBe(true);
  });
});

describe("leavers (last day by Perth's date)", () => {
  it("still sync on their last day", async () => {
    const w = world({ employees: { 501: "2027-01-10" } });
    await refresh(w);
    expect(w.shown["type-annual"]![1001]).toBe(40);
  });

  it("are set to 0 the day after, once, then left alone", async () => {
    const w = world({ employees: { 501: "2027-01-09" }, shown: { "type-annual": { 1001: 40 }, "type-personal": { 1001: 0 } } });
    const first = await refresh(w);
    expect(first.writes.map((c) => c.body)).toEqual([{ balance: 0 }]);
    expect(first.records).toEqual([{ ctUserId: 1001, result: "left", zeroed: true }]);

    w.shown["type-annual"]![1001] = 3; // someone set it by hand afterwards
    const later = await refresh(w, [{ ...JANE, zeroed: true }]);
    expect(later.writes).toEqual([]);
    expect(later.records).toEqual([{ ctUserId: 1001, result: "left" }]);
  });

  it("aren't marked done while a policy is in days, so they're set to 0 once it's fixed", async () => {
    const w = world({ employees: { 501: "2027-01-09" }, shown: { "type-annual": { 1001: 5 }, "type-personal": { 1001: 5 } }, inDays: { "type-annual": [1001] } });
    const done = await refresh(w);
    expect(w.shown).toEqual({ "type-annual": { 1001: 5 }, "type-personal": { 1001: 0 } });
    expect(done.records).toEqual([{ ctUserId: 1001, result: "left" }]);
  });

  it("aren't marked done when setting one balance to 0 failed", async () => {
    const w = world({ employees: { 501: "2027-01-09" }, shown: { "type-annual": { 1001: 40 }, "type-personal": { 1001: 20 } } });
    w.intercept = (c) => (c.method === "PUT" && c.url.pathname.includes("personal") ? { status: 500 } : undefined);
    expect(await refresh(w)).toMatchObject({ status: "retry", records: [{ ctUserId: 1001, result: "failed" }] });
  });

  it("sync again if their end date goes away", async () => {
    const w = world();
    expect((await refresh(w, [{ ...JANE, zeroed: true }])).records).toEqual([{ ctUserId: 1001, result: "ok", zeroed: false }]);
    expect(w.shown["type-annual"]![1001]).toBe(40);
  });

  it("perthDate is already tomorrow at 4 pm UTC", () => {
    expect(perthDate(Date.parse("2027-01-09T15:59:59Z"))).toBe("2027-01-09");
    expect(perthDate(Date.parse("2027-01-09T16:00:00Z"))).toBe("2027-01-10");
  });
});

describe("a failed read writes nothing", () => {
  it.each(["/employee/501/leavebalances", "/employee/501/leaverequest"])("%s: nothing for that person, everyone else goes on, then it's tried again", async (path) => {
    const w = both();
    w.intercept = (c) => (c.url.pathname.endsWith(path) ? { status: 500 } : undefined);
    const done = await refresh(w, [JANE, SAM]);
    expect(w.shown["type-annual"]).toEqual({ 1001: 0, 1002: 10 });
    expect(done).toMatchObject({ status: "retry", reason: "EH answered 500" });
    expect(done.records).toEqual([{ ctUserId: 1001, result: "failed" }, { ctUserId: 1002, result: "ok" }]);
  });

  it.each([
    ["EH's end dates", "/employee/unstructured"],
    ["EH's pay runs", "/payrun"],
    ["a Connecteam balance list", "/policy-types/type-personal/balances"],
    ["Connecteam's requests", "/requests"],
  ])("%s: nothing for anyone", async (_, path) => {
    const w = both();
    w.intercept = (c) => (c.url.pathname.endsWith(path) && c.method === "GET" ? { status: 503 } : undefined);
    const done = await refresh(w, [JANE, SAM]);
    expect(done.writes).toEqual([]);
    expect(done).toMatchObject({ status: "retry", records: [{ result: "failed" }, { result: "failed" }] });
  });

  it("a failed write is tried again too", async () => {
    const w = both();
    w.intercept = (c) => (c.method === "PUT" && c.url.pathname.endsWith("/1001") ? { status: 500 } : undefined);
    const done = await refresh(w, [JANE, SAM]);
    expect(done).toMatchObject({ status: "retry", records: [{ result: "failed" }, { result: "ok" }] });
  });
});

describe("when Connecteam's day is running low", () => {
  it("pauses without calling it a failure", async () => {
    const w = both();
    const low = {
      "x-ratelimit-minute-remaining": "90", "x-ratelimit-minute-reset": String(NOW / 1000 + 60),
      "x-ratelimit-day-limit": "10000", "x-ratelimit-day-remaining": "2500", "x-ratelimit-day-reset": String(NOW / 1000 + 3600),
    };
    w.intercept = (c) => (c.url.host === "api.connecteam.com" ? { body: { data: { balances: [] } }, headers: low } : undefined);
    const done = await refresh(w, [JANE, SAM]);
    expect(done).toMatchObject({ status: "paused", records: [] });
    expect(done.writes).toEqual([]);
  });
});

describe("planBalances, for the preview table", () => {
  it("gives each balance now and next, and flags approved leave payroll never applied", async () => {
    const w = world({
      leave: [
        { ...committed, fromDate: "2026-10-01", toDate: "2026-11-10" }, // ended 61 days ago
        { ...committed, fromDate: "2026-11-11", toDate: "2026-11-11" }, // 60 days ago
        { ...committed, fromDate: "2026-10-01", toDate: "2026-10-01", hoursApplied: 7.6 },
      ],
    });
    const plan = planBalances([JANE], { ...clients(w, fakeApi(answerFrom(w)).fetchImpl), types: TYPES, now: NOW });
    await vi.runAllTimersAsync();
    expect(await plan).toMatchObject({
      outcome: "ok",
      data: [{
        status: "active",
        figures: [{ current: 0, next: 24.8 }, { current: 0, next: 20 }],
        neverApplied: [{ toDate: "2026-11-10", totalHours: 7.6 }],
      }],
    });
  });
});
