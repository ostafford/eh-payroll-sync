import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { SyncStore } from "../../src/db/store.js";
import { LeaveStore } from "../../src/leave/store.js";

const store = new LeaveStore(env.DB);
const sync = new SyncStore(env.DB);

const linked = (ctUserId: number, ehEmployeeId: string | null) =>
  sync.saveEmployeeLink({ ctUserId, ehEmployeeId, lastSyncedTs: 1, lastPayloadHash: null, lastOutcome: "ok" });

beforeEach(async () => {
  await env.DB.batch(["employee_map", "sync_meta", "leave_person", "leave_alert"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

describe("LeaveStore (in workerd, real D1)", () => {
  it("lists only people with a stored EH employee ID", async () => {
    await linked(1, "501");
    await linked(2, null);
    await linked(3, "503");
    await linked(4, "not-a-number");
    expect(await store.listPeople()).toEqual([
      { ctUserId: 1, ehEmployeeId: 501, zeroed: false },
      { ctUserId: 3, ehEmployeeId: 503, zeroed: false },
    ]);
  });

  it("looks up the people a job names, leaving out anyone no longer linked", async () => {
    await linked(1, "501");
    await linked(2, null);
    await linked(3, "503");
    expect(await store.getPeople([3, 2, 99])).toEqual([{ ctUserId: 3, ehEmployeeId: 503, zeroed: false }]);
    expect(await store.getPeople([])).toEqual([]);
  });

  it("finds who an EH employee is", async () => {
    await linked(1, "501");
    await linked(2, "502");
    expect(await store.findByEhEmployeeIds([502, 999])).toEqual([2]);
    expect(await store.findByEhEmployeeIds([])).toEqual([]);
  });

  it("remembers who was set to 0, keeps it through later results, and forgets it when told", async () => {
    await linked(1, "501");
    await store.recordResults([{ ctUserId: 1, result: "left", zeroed: true }], 1_000);
    expect((await store.listPeople())[0]!.zeroed).toBe(true);

    await store.recordResults([{ ctUserId: 1, result: "failed" }], 2_000);
    expect((await store.listPeople())[0]!.zeroed).toBe(true);

    await store.recordResults([{ ctUserId: 1, result: "ok", zeroed: false }], 3_000);
    expect((await store.listPeople())[0]!.zeroed).toBe(false);
  });

  it("claims an alert once per window, and again once released", async () => {
    expect(await store.claimAlert("dead_letter", 1_000, 5_000)).toBe(true);
    expect(await store.claimAlert("dead_letter", 1_000, 5_999)).toBe(false);
    expect(await store.claimAlert("dead_letter", 1_000, 6_000)).toBe(true);
    await store.releaseAlert("dead_letter");
    expect(await store.claimAlert("dead_letter", 1_000, 6_001)).toBe(true);
  });

  it("claims an alert with no window once, for good", async () => {
    expect(await store.claimAlert("request:r-1", null, 5_000)).toBe(true);
    expect(await store.claimAlert("request:r-1", null, 9_999_999_999_999)).toBe(false);
  });

  it("keeps no hours or balances: IDs, times and outcomes only", async () => {
    const columns = async (table: string) =>
      (await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results.map((c) => c.name);
    expect(await columns("leave_person")).toEqual(["ct_user_id", "refreshed_at", "result", "zeroed_at"]);
    expect(await columns("leave_alert")).toEqual(["alert_key", "alerted_at"]);
  });
});
