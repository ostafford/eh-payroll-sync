import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeaveConnecteamClient } from "../src/leave/connecteam.js";
import { fakeApi, type Answer, type Call } from "./support/leave-api.js";
import { fixture } from "./support/leave-fixtures.js";

const NOW = Date.parse("2027-01-10T00:00:10Z");
beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

function client(answer: (call: Call) => Answer, giveUpAt?: number) {
  const api = fakeApi(answer);
  return { ct: new LeaveConnecteamClient({ apiKey: "key", fetchImpl: api.fetchImpl, ...(giveUpAt ? { giveUpAt } : {}) }), calls: api.calls };
}
async function run<T>(work: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return work;
}
/** Connecteam's limit headers on Expert: 100 a minute, 10,000 a day. */
const limits = (minute: number, day: number) => ({
  "x-ratelimit-minute-limit": "100",
  "x-ratelimit-minute-remaining": String(minute),
  "x-ratelimit-minute-reset": String(Date.parse("2027-01-10T00:01:00Z") / 1000),
  "x-ratelimit-day-limit": "10000",
  "x-ratelimit-day-remaining": String(day),
  "x-ratelimit-day-reset": String(Date.parse("2027-01-11T00:00:00Z") / 1000),
});

describe("LeaveConnecteamClient", () => {
  it("reads the balances of the people named, 100 at a time", async () => {
    const { ct, calls } = client(() => ({ body: fixture("ct-balances") }));
    const ids = Array.from({ length: 101 }, (_, i) => i + 1);
    const found = await run(ct.listBalances("type/1", ids));
    expect(found).toMatchObject({ outcome: "ok" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url.pathname).toBe("/time-off/v1/policy-types/type%2F1/balances");
    expect(calls[0]!.url.searchParams.getAll("userIds")).toHaveLength(100);
    expect(calls[0]!.headers.get("x-api-key")).toBe("key");
    expect(found.outcome === "ok" && found.data[0]).toEqual({ userId: 1001, hours: 38.5 });
  });

  it("gives a balance in days no hours, and still reads everyone else's", async () => {
    const body = fixture("ct-balances");
    body.data.balances[0].units = "days";
    const { ct } = client(() => ({ body }));
    const found = await run(ct.listBalances("t", [1001]));
    expect(found.outcome === "ok" && found.data[0]).toEqual({ userId: 1001, hours: null });
    expect(found.outcome === "ok" && found.data).toHaveLength(body.data.balances.length);
  });

  it("reads the approved requests of the people named, without anyone's notes", async () => {
    const { ct, calls } = client(() => {
      const body = fixture("ct-requests");
      body.data.requests = body.data.requests.slice(0, 2);
      body.paging = { offset: 2, total: 2 };
      return { body };
    });
    const found = await run(ct.listApprovedRequests({ from: "2027-01-10", to: "2028-01-09" }));
    expect(found).toEqual({
      outcome: "ok",
      data: [
        { id: "request-1", userId: 1001, policyTypeId: "policy-type-2", startDate: "2027-02-01", endDate: "2027-02-01", hours: 1 },
        { id: "request-2", userId: 1001, policyTypeId: "policy-type-2", startDate: "2027-02-02", endDate: "2027-02-03", hours: 16 },
      ],
    });
    const query = calls[0]!.url.searchParams;
    expect(query.getAll("userIds")).toEqual([]); // One archived user among them, and Connecteam refuses the lot.
    expect(query.getAll("statuses")).toEqual(["approved"]);
  });

  it("gives a request in days, or with no duration, no hours", async () => {
    const { ct } = client(() => {
      const body = fixture("ct-requests");
      const [one, two] = body.data.requests;
      one.duration.units = "days";
      delete two.duration;
      return { body: { data: { requests: [one, two] }, paging: { total: 2 } } };
    });
    expect(await run(ct.listApprovedRequests({ from: "a", to: "b" }))).toMatchObject({ outcome: "ok", data: [{ hours: null }, { hours: null }] });
  });

  it("overlaps its pages, and fails when the list changed under it", async () => {
    const row = (i: number) => ({ ...fixture("ct-requests").data.requests[0], id: `r-${i}` });
    const all = Array.from({ length: 150 }, (_, i) => row(i));
    let total = 150;
    const { ct, calls } = client(({ url }) => {
      const from = Number(url.searchParams.get("offset"));
      return { body: { data: { requests: all.slice(from, from + 100) }, paging: { total } } };
    });
    const found = await run(ct.listApprovedRequests({ from: "a", to: "b" }));
    expect(found.outcome === "ok" && found.data).toHaveLength(150);
    expect(calls.map((c) => c.url.searchParams.get("offset"))).toEqual(["0", "90"]);
    total = 151;
    expect(await run(ct.listApprovedRequests({ from: "a", to: "b" }))).toMatchObject({ outcome: "failed" });
  });

  it("sets a balance", async () => {
    const { ct, calls } = client(() => ({ body: { data: { balance: fixture("ct-balances").data.balances[0] } } }));
    expect(await run(ct.setBalance("type-1", 1001, 32.4))).toEqual({ outcome: "ok", data: null });
    expect(calls[0]).toMatchObject({ method: "PUT", body: { balance: 32.4 } });
    expect(calls[0]!.url.pathname).toBe("/time-off/v1/policy-types/type-1/balances/1001");
  });

  it("never sends a balance that isn't a real number of hours", async () => {
    const { ct, calls } = client(() => ({}));
    for (const bad of [Number.NaN, Infinity, -1]) await expect(ct.setBalance("t", 1, bad)).rejects.toThrow(/not a balance/);
    expect(calls).toHaveLength(0);
  });
});

describe("LeaveConnecteamClient gives way to onboarding", () => {
  const twice = async (minute: number, day: number, giveUpAt?: number) => {
    const { ct, calls } = client(() => ({ body: fixture("ct-policy-types"), headers: limits(minute, day) }), giveUpAt);
    await run(ct.listPolicyTypes());
    const second = await run(ct.listPolicyTypes());
    return { second, calls };
  };

  it("carries on with 41 calls left in the minute and over 25% of the day", async () => {
    const { calls } = await twice(41, 2501);
    expect(calls.map((c) => c.at)).toEqual([NOW, NOW]);
  });

  it("at 40 left in the minute, waits for the next one", async () => {
    const { calls } = await twice(40, 9000);
    expect(calls[1]!.at).toBe(Date.parse("2027-01-10T00:01:00Z"));
  });

  it("fails rather than wait past its time", async () => {
    const { second, calls } = await twice(40, 9000, NOW + 10_000);
    expect(second).toEqual({ outcome: "failed", status: null, reason: "ran out of time" });
    expect(calls).toHaveLength(1);
  });

  it("at 25% left in the day, stops: nothing is sent until tomorrow", async () => {
    const { second, calls } = await twice(90, 2500);
    expect(second).toEqual({ outcome: "paused" });
    expect(calls).toHaveLength(1);
  });
});
