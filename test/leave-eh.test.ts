import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeaveEhClient } from "../src/leave/eh.js";
import { fakeApi, type Answer, type Call } from "./support/leave-api.js";
import { fixture } from "./support/leave-fixtures.js";

beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2027-01-10T00:00:00Z") }));
afterEach(() => void vi.useRealTimers());

function client(answer: (call: Call) => Answer, giveUpAt?: number) {
  const api = fakeApi(answer);
  const eh = new LeaveEhClient({ apiKey: "key", businessId: "555", fetchImpl: api.fetchImpl, ...(giveUpAt ? { giveUpAt } : {}) });
  return { eh, calls: api.calls };
}
/** Runs the pacing waits too. */
async function run<T>(work: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return work;
}

describe("LeaveEhClient reads", () => {
  it("balances in hours, by leave category, with no asAtDate", async () => {
    const { eh, calls } = client(() => ({ body: fixture("eh-leave-balances") }));
    const found = await run(eh.getBalances(501));
    expect(found).toEqual({
      outcome: "ok",
      data: [
        { leaveCategoryId: 701, ehBalance: 8, inHours: true },
        { leaveCategoryId: 703, ehBalance: 0, inHours: false },
      ],
    });
    expect(calls[0]!.url.href).toBe("https://api.yourpayroll.com.au/api/v2/business/555/employee/501/leavebalances");
    expect(calls[0]!.headers.get("authorization")).toBe(`Basic ${btoa("key:")}`);
  });

  it("approved leave only", async () => {
    const rows = fixture("eh-leave-records");
    rows[1].status = "Approved";
    const { eh } = client(() => ({ body: rows }));
    expect(await run(eh.listApprovedLeave(503))).toEqual({
      outcome: "ok",
      data: [{ leaveCategoryId: 701, fromDate: "2027-02-01", toDate: "2027-02-01", totalHours: 7.6, hoursApplied: 0 }],
    });
  });

  it("leave taken in pay runs that aren't finalised, as positive hours, without accruals or leave payroll typed in", async () => {
    const { eh, calls } = client(({ url }) => ({
      body: url.pathname.endsWith("/payrun") ? fixture("eh-made-up-pay-runs") : fixture("eh-made-up-pay-run-leave"),
    }));
    expect(await run(eh.listUnfinalisedPayRunLeave())).toEqual({
      outcome: "ok",
      data: [{ employeeId: 501, leaveCategoryId: 701, hours: 7.6 }],
    });
    expect(calls.map((c) => c.url.pathname.split("/555")[1])).toEqual(["/payrun", "/payrun/802/leaveaccrued"]);
  });

  it("one person's end date with a filter, and asks for nothing else about them", async () => {
    const { eh, calls } = client(() => ({ body: [{ id: 503, endDate: "2027-01-29T00:00:00" }] }));
    expect(await run(eh.getEndDates([503]))).toEqual({ outcome: "ok", data: new Map([[503, "2027-01-29"]]) });
    expect(calls[0]!.url.searchParams.get("$select")).toBe("Id,EndDate");
    expect(calls[0]!.url.searchParams.get("$filter")).toBe("Id eq 503");
  });

  it("several people's end dates from the full list, since EH fails on a long filter; anyone it hasn't got is left out", async () => {
    const everyone = Array.from({ length: 130 }, (_, i) => ({ id: i + 1, endDate: null }));
    const { eh, calls } = client(({ url }) => {
      const after = Number(/Id gt (\d+)/.exec(url.searchParams.get("$filter") ?? "")?.[1] ?? 0);
      return { body: everyone.filter((e) => e.id > after).slice(0, 100) };
    });
    expect(await run(eh.getEndDates([2, 129, 999]))).toEqual({ outcome: "ok", data: new Map([[2, null], [129, null]]) });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url.searchParams.get("$filter")).toBe("Id gt 100");
  });

  it("leave categories", async () => {
    const { eh } = client(() => ({ body: fixture("eh-leave-categories") }));
    const found = await run(eh.listCategories());
    expect(found).toMatchObject({ outcome: "ok", data: [{ id: 701, name: "Annual Leave", unit: "Hours", untracked: false }, {}, {}] });
  });
});

describe("LeaveEhClient failures", () => {
  it.each([
    ["a refused key", { status: 401, body: "no: secret detail" }, { status: 401, reason: "EH answered 401" }],
    ["EH down", { status: 503, body: "" }, { status: 503, reason: "EH answered 503" }],
    ["a dropped connection", "drop", { status: null, reason: "EH couldn't be reached" }],
    ["no answer", "hang", { status: null, reason: "EH didn't answer in time" }],
    ["a page that isn't JSON", { body: "<html>" }, { status: 200, reason: "EH's answer couldn't be read" }],
    ["a shape it doesn't know", { body: [{ leaveCategoryId: 701 }] }, { status: 200, reason: "EH's answer couldn't be read" }],
    ["a redirect", { status: 302, headers: { location: "https://elsewhere" } }, { status: 302, reason: "EH answered 302" }],
  ] as Array<[string, Answer, object]>)("%s is a failure that says why, without EH's own words", async (_, answer, expected) => {
    const { eh } = client(() => answer);
    expect(await run(eh.getBalances(501))).toEqual({ outcome: "failed", ...expected });
  });

  it("a pay run deleted while its leave was being read fails the read, rather than leaving hours out", async () => {
    const { eh } = client(({ url }) => (url.pathname.endsWith("/payrun") ? { body: fixture("eh-made-up-pay-runs") } : { status: 404 }));
    expect(await run(eh.listUnfinalisedPayRunLeave())).toMatchObject({ outcome: "failed", status: 404 });
  });

  it("a page out of order is a failure, since rows could be missing", async () => {
    const { eh } = client(() => ({ body: [{ id: 2, endDate: null }, { id: 1, endDate: null }] }));
    expect(await run(eh.getEndDates([1, 2]))).toMatchObject({ outcome: "failed" });
  });

  it("starts nothing once its time is up", async () => {
    const { eh, calls } = client(() => ({ body: [] }), Date.now() + 100);
    expect(await run(eh.getBalances(501))).toEqual({ outcome: "failed", status: null, reason: "ran out of time" });
    expect(calls).toHaveLength(0);
  });
});

describe("LeaveEhClient pace", () => {
  it("makes at most 2 calls a second, the first one included, so onboarding keeps the other 3", async () => {
    const start = Date.now();
    const { eh, calls } = client(() => ({ body: [] }));
    await run(Promise.all([1, 2, 3, 4].map((id) => eh.getBalances(id))));
    expect(calls.map((c) => c.at - start)).toEqual([500, 1000, 1500, 2000]);
  });
});
