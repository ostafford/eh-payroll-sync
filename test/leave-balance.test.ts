/** The Mirrored balance formula, line by line, with the figures worked out by hand in docs/leave-phase-1-plan.md. */
import { describe, it, expect } from "vitest";
import { mirroredBalance } from "../src/leave/balance.js";
import type { ApprovedRequest } from "../src/leave/connecteam.js";
import type { ApprovedLeave } from "../src/leave/eh.js";

const TODAY = "2027-01-10";
const ANNUAL = { name: "Annual Leave", policyTypeId: "type-annual", leaveCategoryId: 701 };

const leave = (over: Partial<ApprovedLeave> = {}): ApprovedLeave => ({
  leaveCategoryId: 701,
  fromDate: "2027-02-01",
  toDate: "2027-02-01",
  totalHours: 7.6,
  hoursApplied: 0,
  ...over,
});
const request = (over: Partial<ApprovedRequest> = {}): ApprovedRequest => ({
  id: "r-1",
  userId: 1001,
  policyTypeId: "type-annual",
  startDate: "2027-03-01",
  endDate: "2027-03-01",
  hours: 7.6,
  ...over,
});
const work = (over: Partial<Parameters<typeof mirroredBalance>[1]> = {}) =>
  mirroredBalance(ANNUAL, { ehBalance: 40, leave: [], payRunLeave: [], requests: [], today: TODAY, ...over });

describe("mirroredBalance", () => {
  it("is EH's balance when nothing is committed", () => {
    expect(work()).toEqual({ hours: 40, notInEh: [] });
  });

  it("takes off approved leave EH hasn't: 40 h with 7.6 h approved shows 32.4 h", () => {
    expect(work({ leave: [leave()] }).hours).toBe(32.4);
  });

  it("doesn't jump when that leave goes into a draft pay run, or back out", () => {
    const inDraft = work({ leave: [leave({ hoursApplied: 7.6 })], payRunLeave: [{ leaveCategoryId: 701, hours: 7.6 }] });
    expect(inDraft.hours).toBe(32.4);
  });

  it("doesn't jump when the pay run is finalised and EH takes the hours off", () => {
    expect(work({ ehBalance: 32.4, leave: [leave({ hoursApplied: 7.6 })] }).hours).toBe(32.4);
  });

  it("counts only the part not applied yet", () => {
    expect(work({ leave: [leave({ totalHours: 15.2, hoursApplied: 7.6 })] }).hours).toBe(32.4);
  });

  it("never adds hours when more was applied than the leave now says", () => {
    expect(work({ leave: [leave({ totalHours: 3.8, hoursApplied: 7.6 })] }).hours).toBe(40);
  });

  it("leaves other leave categories and policy types out", () => {
    const other = work({
      leave: [leave({ leaveCategoryId: 704 })],
      payRunLeave: [{ leaveCategoryId: 704, hours: 7.6 }],
      requests: [request({ policyTypeId: "type-personal" })],
    });
    expect(other).toEqual({ hours: 40, notInEh: [] });
  });

  it("never goes below 0", () => {
    expect(work({ ehBalance: 5, leave: [leave()] }).hours).toBe(0);
    expect(work({ ehBalance: -12.5 }).hours).toBe(0);
  });

  it("rounds to hundredths of an hour, with no float dust", () => {
    expect(work({ ehBalance: 22.92314 }).hours).toBe(22.92);
    expect(work({ ehBalance: 0.3, leave: [leave({ totalHours: 0.1 }), leave({ totalHours: 0.1 })] }).hours).toBe(0.1);
    expect(Object.is(work({ ehBalance: -0.001 }).hours, 0)).toBe(true);
  });
});

describe("the safety net: a request approved in Connecteam that EH doesn't have", () => {
  it("is taken off, and named so the admin can be told", () => {
    expect(work({ requests: [request()] })).toEqual({ hours: 32.4, notInEh: [request()] });
  });

  it("isn't taken off twice once EH has approved leave on any of its dates", () => {
    const requests = [request({ startDate: "2027-02-01", endDate: "2027-02-03", hours: 22.8 })];
    expect(work({ leave: [leave({ fromDate: "2027-02-03", toDate: "2027-02-05" })], requests })).toEqual({ hours: 32.4, notInEh: [] });
  });

  it("still counts when EH's leave only sits next to it", () => {
    const requests = [request({ startDate: "2027-02-02", endDate: "2027-02-02" })];
    expect(work({ leave: [leave()], requests }).hours).toBe(24.8);
  });

  it("is over once its last day has passed, and still counts on that day", () => {
    expect(work({ requests: [request({ startDate: "2027-01-08", endDate: "2027-01-09" })] }).hours).toBe(40);
    expect(work({ requests: [request({ startDate: "2027-01-08", endDate: TODAY })] }).hours).toBe(32.4);
  });

  it("gives no figure when Connecteam doesn't give its hours, rather than one that's too high", () => {
    expect(work({ requests: [request({ hours: null })] }).hours).toBeNull();
  });
});
