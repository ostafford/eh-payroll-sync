/**
 * People left undecided in the link stage (#264), against real local D1: what
 * the stage's own statements store, and what the sync job reads back.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { buildHealth } from "../../src/health.js";
import { SyncStore } from "../../src/db/store.js";
import { clearUndecidedSql, leaveUndecidedSql } from "../../scripts/lib/link-changes.js";

const store = new SyncStore(env.DB);
const run = (sql: string | null) => env.DB.prepare(sql!).run();

beforeEach(async () => {
  await env.DB.batch(["undecided_link", "pending_link", "employee_map", "sync_log"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

describe("people left undecided in the link stage", () => {
  it("are marked until a decision clears them, keeping when they were first left", async () => {
    await run(leaveUndecidedSql([1, 2], 100));
    await run(leaveUndecidedSql([2, 3], 200));
    expect(await Promise.all([1, 2, 3, 4].map((id) => store.isUndecided(id)))).toEqual([true, true, true, false]);
    const { results } = await env.DB.prepare("SELECT left_at AS leftAt FROM undecided_link WHERE ct_user_id = 2").all();
    expect(results).toEqual([{ leftAt: 100 }]);

    await run(clearUndecidedSql([1, 3]));
    expect(await Promise.all([1, 2, 3].map((id) => store.isUndecided(id)))).toEqual([false, true, false]);
  });

  it("aren't on the Link list: neither the digest's counts nor /health include them", async () => {
    await run(leaveUndecidedSql([1, 2], 100));
    expect(await store.countLinkList()).toEqual({ pending: 0, awaitingApproval: 0, awaitingStart: 0, awaitingRelease: 0 });
    expect(await store.listUnsyncedLinks()).toEqual([]);
    expect((await buildHealth(env)).ops).toMatchObject({ pendingLinks: 0, held: 0 });
  });

  it("writes nothing for nobody", () => {
    expect(leaveUndecidedSql([], 1)).toBeNull();
    expect(clearUndecidedSql([])).toBeNull();
  });
});
