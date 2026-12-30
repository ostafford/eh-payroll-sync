import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { SyncStore } from "../../src/db/store.js";
import { runSweep, type SweepDeps } from "../../src/cron/sweep.js";
import type { OnboardingAssignment } from "../../src/connecteam/types.js";
import type { SyncJob } from "../../src/sync/job.js";
import { releaseLinkingSql, startTrialSql } from "../../scripts/lib/link-changes.js";

const asg = (over: Partial<OnboardingAssignment>): OnboardingAssignment => ({
  id: 1,
  userId: 100,
  status: "in_progress",
  isWaitingApproval: false,
  ...over,
});

function deps(list: OnboardingAssignment[]) {
  const store = new SyncStore(env.DB);
  const enqueued: SyncJob[] = [];
  const d: SweepDeps = {
    packId: 5474,
    listAssignments: async () => ({ outcome: "ok", data: list }),
    rateLimit: () => null,
    readState: () => store.readOnboardingState(),
    writeState: (a, seenAt) => store.writeOnboardingState(a, seenAt),
    listUnsyncedLinks: () => store.listUnsyncedLinks(),
    markLinksQueued: (ids) => store.markLinksQueued(ids),
    enqueue: async (jobs) => {
      enqueued.push(...jobs);
    },
    now: () => 1_700_000_000_000,
  };
  return { d, enqueued, store };
}

beforeEach(async () => {
  for (const t of ["onboarding_state", "pending_link", "employee_map", "link_trial", "sync_meta", "sync_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
});

describe("cron sweep (in workerd, real D1)", () => {
  it("persists assignment state to onboarding_state and enqueues approvals once", async () => {
    const list = [
      asg({ id: 1, userId: 101, status: "completed" }),
      asg({ id: 2, userId: 102, status: "in_progress" }),
    ];
    const { d, enqueued } = deps(list);

    const first = await runSweep(d);
    expect(first).toMatchObject({ status: "ok", enqueued: 1 });
    expect(enqueued).toEqual([{ reason: "approval", ctUserId: 101, eventTimestamp: 1_700_000_000_000 }]);

    const rows = await env.DB.prepare("SELECT assignment_id, ct_user_id, status FROM onboarding_state ORDER BY assignment_id").all<{
      assignment_id: number;
      ct_user_id: number;
      status: string;
    }>();
    expect(rows.results).toEqual([
      { assignment_id: 1, ct_user_id: 101, status: "completed" },
      { assignment_id: 2, ct_user_id: 102, status: "in_progress" },
    ]);

    // Second sweep, nothing changed -> no new enqueue.
    const second = await runSweep(deps(list).d);
    // (fresh deps, but same D1) -> read sees the stored rows
    expect(second).toMatchObject({ status: "ok", enqueued: 0 });
  });

  it("re-enqueues after un-approve then re-approve", async () => {
    let list = [asg({ id: 1, userId: 101, status: "completed" })];
    const run = () => deps(list);

    const a = run();
    await runSweep(a.d);
    expect(a.enqueued).toHaveLength(1);

    list = [asg({ id: 1, userId: 101, status: "in_progress" })];
    const b = run();
    await runSweep(b.d);
    expect(b.enqueued).toHaveLength(0);

    list = [asg({ id: 1, userId: 101, status: "completed" })];
    const c = run();
    await runSweep(c.d);
    expect(c.enqueued).toEqual([{ reason: "approval", ctUserId: 101, eventTimestamp: 1_700_000_000_000 }]);
  });
});

describe("cron sweep: 45 confirmed pairs (#258)", () => {
  const run = (sql: string) => env.DB.batch(sql.split("\n").map((s) => env.DB.prepare(s)));
  const ids = Array.from({ length: 45 }, (_, i) => 201 + i);
  /** One sweep's queued ids, with these packs. */
  const sweep = async (list: OnboardingAssignment[] = []) => {
    const h = deps(list);
    await runSweep(h.d);
    return h.enqueued;
  };
  beforeEach(async () => {
    const { store } = deps([]);
    for (const id of ids) await store.savePendingLink({ ctUserId: id, ehEmployeeId: String(40000 + id), confirmedAt: 1 });
  });

  it("queues none before the trial, only the 5 trial pairs during it, then 20, 20 and nobody left out once released", async () => {
    expect(await sweep()).toEqual([]);

    await run(startTrialSql(ids.slice(0, 5), 10));
    expect((await sweep()).map((j) => [j.reason, j.ctUserId])).toEqual(ids.slice(0, 5).map((id) => ["link", id]));
    expect(await sweep()).toEqual([]);
    expect(await sweep()).toEqual([]);

    await run(releaseLinkingSql(20));
    const ticks = [await sweep(), await sweep(), await sweep()];
    expect(ticks.map((t) => t.length)).toEqual([20, 20, 0]);
    expect(ticks.flat().map((j) => j.ctUserId)).toEqual(ids.slice(5));
  });

  it("with 45 waiting pairs released, three sweeps queue 20, 20 and 5, and a fourth queues none", async () => {
    await run(releaseLinkingSql(20));
    const ticks = [await sweep(), await sweep(), await sweep(), await sweep()];
    expect(ticks.map((t) => t.length)).toEqual([20, 20, 5, 0]);
    expect(new Set(ticks.flat().map((j) => j.ctUserId)).size).toBe(45);
  });

  it("an approval during the pause doesn't lose the pair its place: it's queued after release", async () => {
    await run(startTrialSql(ids.slice(0, 5), 10));
    await sweep();
    const approved = [asg({ id: 1, userId: 245, status: "completed" })];
    expect((await sweep(approved)).map((j) => [j.reason, j.ctUserId])).toEqual([["approval", 245]]);
    expect(await sweep(approved)).toEqual([]);

    await run(releaseLinkingSql(20));
    const after = [...(await sweep(approved)), ...(await sweep(approved))];
    expect(after.filter((j) => j.ctUserId === 245)).toHaveLength(1);
  });
});
