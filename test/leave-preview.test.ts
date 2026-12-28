import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { leavePreview } from "../scripts/lib/leave-preview.js";
import type { LeavePerson } from "../src/leave/people.js";
import { fakeApi } from "./support/leave-api.js";
import { answerFrom, clients, world, type World } from "./support/leave-world.js";

const TYPES = [
  { name: "Annual Leave", policyTypeId: "type-annual", leaveCategoryId: 701 },
  { name: "Sick Leave", policyTypeId: "type-personal", leaveCategoryId: 704 },
];
const NOW = Date.parse("2027-01-10T00:00:00Z");
const person = (ctUserId: number, ehEmployeeId: number, zeroed = false): LeavePerson => ({ ctUserId, ehEmployeeId, zeroed });
const NAMES = new Map([[1001, "Jane Doe"], [1002, "Ari Abara"]]);
const leave = { employeeId: 501, leaveCategoryId: 701, fromDate: "2027-02-01", toDate: "2027-02-02", totalHours: 15.2, hoursApplied: 0, status: "Approved" };

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

async function preview(w: World, people = [person(1001, 501)]) {
  const api = fakeApi(answerFrom(w));
  const work = leavePreview({ ...clients(w, api.fetchImpl), people, names: NAMES, types: TYPES, now: NOW });
  work.catch(() => {});
  await vi.runAllTimersAsync();
  const { lines, complete } = await work;
  const row = (...words: string[]) => lines.find((line) => words.every((word) => line.includes(word)))?.trim().split(/ {2,}/);
  return { text: lines.join("\n"), row, complete, calls: api.calls };
}

describe("npm run leave:preview", () => {
  it("shows EH's balance, Connecteam's now, and what it would become, and writes nothing", async () => {
    const { row, calls, complete } = await preview(world({ leave: [leave], shown: { "type-annual": { 1001: 38 }, "type-personal": { 1001: 20 } } }));
    expect(row("Jane Doe", "Annual Leave")).toEqual(["Jane Doe", "Annual Leave", "40.00", "38.00", "24.80", "changes"]);
    expect(row("Jane Doe", "Sick Leave")).toEqual(["Jane Doe", "Sick Leave", "20.00", "20.00", "20.00", "same"]);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(complete).toBe(true);
  });

  it("lists people by name, with an ID for anyone Connecteam no longer names", async () => {
    const w = world({ employees: { 501: null, 502: null, 503: null } });
    const { text } = await preview(w, [person(1001, 501), person(1002, 502), person(1003, 503)]);
    expect(text.indexOf("Ari Abara")).toBeLessThan(text.indexOf("Connecteam user 1003"));
    expect(text.indexOf("Connecteam user 1003")).toBeLessThan(text.indexOf("Jane Doe"));
  });

  it("says why a balance is left alone", async () => {
    const w = world({ ehBalance: { 501: { 701: 40 } }, shown: { "type-annual": {}, "type-personal": { 1001: 3 } } });
    const { row } = await preview(w);
    expect(row("Annual Leave")!.at(-1)).toMatch(/isn't on this Connecteam policy/);
    expect(row("Sick Leave")!.at(-1)).toMatch(/EH has no balance/);
  });

  it("shows who goes to 0 because they left, and who can't be found or read", async () => {
    const w = world({ employees: { 501: "2027-01-01", 503: null }, shown: { "type-annual": { 1001: 8 }, "type-personal": {} } });
    w.intercept = (c) => (c.url.pathname.includes("/employee/503/") ? { status: 500 } : undefined);
    const { row, complete, text } = await preview(w, [person(1001, 501), person(1002, 502), person(1003, 503)]);
    expect(row("Jane Doe", "Annual Leave")).toEqual(["Jane Doe", "Annual Leave", "–", "8.00", "0.00", "changes: they've left"]);
    expect(text).toMatch(/Ari Abara.*EH has no employee with their stored ID/);
    expect(text).toMatch(/Connecteam user 1003.*EH answered 500/);
    expect(complete).toBe(false);
  });

  it("lists time off approved in Connecteam that EH doesn't have", async () => {
    const requests = [{ id: "r-1", userId: 1001, policyTypeId: "type-annual", startDate: "2027-03-01", endDate: "2027-03-02", hours: 15.2 }];
    const { text } = await preview(world({ requests }));
    expect(text).toMatch(/Approved in Connecteam, but not in EH[^]*Jane Doe.*2027-03-01 to 2027-03-02/);
  });

  it("lists old approved leave that never went into a pay run", async () => {
    const old = { ...leave, fromDate: "2026-09-01", toDate: "2026-09-01", totalHours: 7.6 };
    expect((await preview(world({ leave: [old] }))).text).toMatch(/never put in a pay run[^]*Jane Doe.*2026-09-01.*7\.60 h/);
    expect((await preview(world({ leave: [leave] }))).text).not.toMatch(/never put in a pay run/);
  });

  it("stops with the reason when a whole read fails", async () => {
    const w = world();
    w.intercept = (c) => (c.url.pathname.endsWith("/payrun") ? { status: 403 } : undefined);
    await expect(preview(w)).rejects.toThrow("EH answered 403");
  });

  it("reads people in the same groups the sync does", async () => {
    const people = Array.from({ length: 30 }, (_, i) => person(2000 + i, 600 + i));
    const { calls } = await preview(world({ employees: Object.fromEntries(people.map((p) => [p.ehEmployeeId, null])) }), people);
    expect(calls.filter((c) => c.url.pathname.endsWith("/requests"))).toHaveLength(2);
  });
});
