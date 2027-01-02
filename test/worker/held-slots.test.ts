/**
 * The daily recheck's Held slots (#263), end to end on real local D1: the
 * recheck queues, the jobs run, and the next day's recheck queues again.
 */
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import worker from "../../src/index.js";
import { ConnecteamClient } from "../../src/connecteam/client.js";
import { runRecheck } from "../../src/cron/recheck.js";
import { SyncStore } from "../../src/db/store.js";
import { EhPayrollClient } from "../../src/eh/client.js";
import { loadFieldMap } from "../../src/mapping/loader.js";
import { buildStatusRoster, runStatusDigestNow } from "../../src/status/service.js";
import { dispatchBatch, runSyncJob, type SyncDeps } from "../../src/sync/consumer.js";
import type { SyncJob } from "../../src/sync/job.js";
import { releaseLinkingSql } from "../../scripts/lib/link-changes.js";
import { syntheticUser } from "../fixtures/connecteam-user.js";

const DAY = 24 * 60 * 60 * 1000;
const START = 1_700_000_000_000;
const DLQ = "eh-payroll-sync-dlq";
const store = new SyncStore(env.DB);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(async () => {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'",
  ).all<{ name: string }>();
  await env.DB.batch(results.map((t) => env.DB.prepare(`DELETE FROM "${t.name}"`)));
});

/**
 * A Connecteam that leaves archived people out of every lookup, as the real
 * one does, and an EH where everyone's email matches employee 40213 (so a new
 * hire is held again) and no employee can be found by id (so a pair is blocked).
 */
function world(people: readonly number[]) {
  const w = { archived: new Set<number>(), usersDown: false, ehDown: false, alerts: [] as string[], day: 0 };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname === "/users/v1/users") {
      if (w.usersDown) return json(503, { message: "unavailable" });
      const asked = u.searchParams.getAll("userIds").map(Number);
      const users = people.filter((id) => !w.archived.has(id) && (!asked.length || asked.includes(id)));
      return json(200, { requestId: "r", data: { users: users.map((userId) => ({ ...syntheticUser, userId })) }, paging: { offset: users.length, total: users.length } });
    }
    if (u.pathname.startsWith("/chat/")) {
      w.alerts.push(JSON.parse(init!.body as string).text);
      return json(200, { requestId: "r", data: {} });
    }
    if (w.ehDown) return json(503, { message: "unavailable" });
    if (u.searchParams.has("$filter")) return json(200, [{ id: 40213, emailAddress: "sam.rivera@example.com", status: "Active" }]);
    if ((init?.method ?? "GET") === "GET") return json(404, { message: "not found" });
    throw new Error(`unexpected write: ${init?.method} ${u}`);
  }) as unknown as typeof fetch;
  const ct = new ConnecteamClient({ apiKey: "k", customPublisherId: 1, fetchImpl });
  const now = () => START + w.day * DAY;
  const deps: SyncDeps = {
    ct,
    eh: new EhPayrollClient({ apiKey: "k", businessId: "555455", fetchImpl }),
    store,
    fieldMap: loadFieldMap("_example"),
    adminChannelId: "chan-1",
    baselineKey: "k-one",
    now,
  };
  /** One day's recheck: who it queued. Their jobs then run, unless `run` is false. */
  const recheck = async ({ run = true } = {}): Promise<number[]> => {
    w.day++;
    const jobs: SyncJob[] = [];
    await runRecheck({ eh: deps.eh, ct, store, adminChannelId: "chan-1", now, enqueue: async (queued) => void jobs.push(...queued) });
    if (run) for (const job of jobs) await runSyncJob(job, deps);
    return jobs.map((j) => j.ctUserId);
  };
  return Object.assign(w, { deps, recheck, now });
}

/** Held since before today, in id order. */
const hold = (ids: readonly number[]) =>
  env.DB.batch(
    ids.map((id) => env.DB.prepare("INSERT INTO employee_map (ct_user_id, last_outcome, last_synced_ts, updated_at) VALUES (?, 'existing_match', 1, ?)").bind(id, id)),
  );
const release = () => env.DB.batch(releaseLinkingSql(500).split("\n").map((s) => env.DB.prepare(s)));
const audit = async (ctUserId: number) =>
  (await env.DB.prepare("SELECT outcome, detail FROM sync_log WHERE ct_user_id = ? ORDER BY id").bind(ctUserId).all<{ outcome: string; detail: string }>()).results;

describe("the recheck's 20 Held slots go round everyone (#263)", () => {
  it("the first 20 archived: the second run queues the others", async () => {
    await hold(range(1, 25));
    const w = world(range(1, 25));
    range(1, 20).forEach((id) => w.archived.add(id));

    expect(await w.recheck()).toEqual(range(1, 20));
    expect(await w.recheck()).toEqual(range(21, 25));
  });

  it("the first 20 blocked pairs: the second run queues the others, and the pairs stay Held and on the Link list", async () => {
    await hold(range(1, 25));
    await release();
    for (const id of range(1, 20)) await store.savePendingLink({ ctUserId: id, ehEmployeeId: String(50000 + id), confirmedAt: 1 });
    const w = world(range(1, 25));

    expect(await w.recheck()).toEqual(range(1, 20));
    expect((await audit(1)).map((r) => r.outcome)).toEqual(["collision"]);
    expect((await w.recheck()).slice(0, 5)).toEqual(range(21, 25));
    expect(await store.getEmployeeLink(1)).toMatchObject({ lastOutcome: "existing_match", ehEmployeeId: null });
    expect(await store.getPendingLink(1)).toMatchObject({ ehEmployeeId: "50001" });
  });

  it("the first 20 held again: they still move to the back", async () => {
    await hold(range(1, 25));
    const w = world(range(1, 25));

    expect(await w.recheck()).toEqual(range(1, 20));
    expect((await w.recheck()).slice(0, 5)).toEqual(range(21, 25));
  });
});

describe("someone archived in Connecteam (#263)", () => {
  const health = async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request("https://w.example/health"), env, ctx);
    await waitOnExecutionContext(ctx);
    return ((await res.json()) as { ops: Record<string, number> }).ops;
  };
  const baseline = { keyId: "k1", units: { phone: "fp-phone" } };

  it("gets one audit row, by reason only, however often a job finds them archived", async () => {
    await hold([1]);
    const w = world([1]);
    w.archived.add(1);

    await w.recheck();
    for (const eventTimestamp of [w.now() + 1, w.now() + 2]) {
      expect(await runSyncJob({ reason: "approval", ctUserId: 1, eventTimestamp }, w.deps)).toMatchObject({ status: "skipped" });
    }
    expect(await audit(1)).toEqual([{ outcome: "archived", detail: "archived or deleted in Connecteam" }]);
    expect(w.alerts).toEqual([]);
  });

  it("leaves the Link list counts in /health and the digest, and is back in them once unarchived", async () => {
    await release();
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "50001", confirmedAt: 1, baseline });
    await store.savePendingLink({ ctUserId: 2, ehEmployeeId: null, confirmedAt: 1 });
    const w = world([1, 2]);
    w.archived.add(1);
    expect((await health()).pendingLinks).toBe(2); // Not known yet.

    await runSyncJob({ reason: "link", ctUserId: 1, eventTimestamp: 5 }, w.deps);
    expect((await health()).pendingLinks).toBe(1);
    expect(await store.countLinkList()).toMatchObject({ pending: 1, awaitingApproval: 1 });

    w.archived.clear();
    await w.recheck();
    expect((await health()).pendingLinks).toBe(2);
  });

  it("Held: isn't waiting on the admin in the digest, /status or /health, and is again once unarchived (#298)", async () => {
    await hold([1, 2]);
    const w = world([1, 2]);
    const surfaces = async () => {
      w.alerts.length = 0;
      await runStatusDigestNow({ store, ct: w.deps.ct, adminChannelId: "chan-1" });
      const status = await buildStatusRoster({ store, ct: w.deps.ct });
      const { held, waitingAdmin, ready } = await health();
      return { digest: w.alerts.join("\n"), status, ops: { held, waitingAdmin, ready } };
    };
    await w.recheck();
    const before = await surfaces();
    expect(before.digest).toContain("2 of 2 employees need attention");
    expect(before.ops).toEqual({ held: 2, waitingAdmin: 2, ready: 0 });

    w.archived.add(1);
    await w.recheck();
    const during = await surfaces();
    expect(during.digest).toContain("1 of 1 employees need attention");
    expect(during.digest).not.toContain("Connecteam user 1 ");
    expect(during.status.employees.map((e) => e.ctUserId)).toEqual([2]);
    expect(during.status.counts).toMatchObject({ waitingAdmin: 1, ready: 0 });
    expect(during.ops).toEqual({ held: 1, waitingAdmin: 1, ready: 0 });

    w.archived.clear();
    await w.recheck({ run: false });
    const after = await surfaces();
    expect(after.digest).toBe(before.digest);
    expect(after.status.employees).toEqual(before.status.employees);
    expect(after.ops).toEqual(before.ops);
  });

  it("Ready, Broken, in a Correction cycle or with an EH follow-up: keeps their state (#298)", async () => {
    const saved = { ehEmployeeId: "555", lastSyncedTs: 1, lastPayloadHash: "h" };
    for (const [ctUserId, lastOutcome] of [[1, "ok"], [2, "correction"], [3, "follow_up"]] as const) {
      await store.saveEmployeeLink({ ctUserId, ...saved, lastOutcome });
    }
    await hold([4]);
    await store.appendSyncLog({ ctUserId: 4, at: 1, outcome: "dead_letter", detail: "retries exhausted" });
    const states = async () => (await buildStatusRoster({ store, ct: world([1, 2, 3, 4]).deps.ct })).employees.map((e) => e.state);
    const before = await states();
    expect(before).toEqual(["ready", "waiting_on_employee", "waiting_on_admin", "broken"]);

    for (const id of range(1, 4)) await store.markArchived(id, 2);
    expect(await states()).toEqual(before);
    // Broken is how they show, but they're Held too, and that count drops them.
    expect(await health()).toMatchObject({ ready: 1, waitingEmployee: 1, waitingAdmin: 1, broken: 1, held: 0 });
  });

  it("unarchived: the next recheck queues a Held person again", async () => {
    await hold([1]);
    const w = world([1]);
    w.archived.add(1);
    expect([await w.recheck(), await w.recheck()]).toEqual([[1], []]);

    w.archived.clear();
    expect(await w.recheck()).toEqual([1]);
    expect((await audit(1)).map((r) => r.outcome)).toEqual(["archived", "existing_match"]);
  });

  it("unarchived: their pair is queued for its link again, its stored Baseline intact, and nobody else's is", async () => {
    await release();
    for (const ctUserId of [1, 2]) await store.savePendingLink({ ctUserId, ehEmployeeId: `5000${ctUserId}`, confirmedAt: 1, baseline });
    await store.markLinksQueued([1, 2]);
    const w = world([1, 2]);
    w.archived.add(1);
    await runSyncJob({ reason: "link", ctUserId: 1, eventTimestamp: 5 }, w.deps);
    await w.recheck();
    expect(await store.listUnsyncedLinks()).toEqual([]);

    w.archived.clear();
    await w.recheck();
    expect(await store.listUnsyncedLinks()).toEqual([{ ctUserId: 1, reason: "link" }]);
    expect(await store.getPendingLink(1)).toEqual({ ctUserId: 1, ehEmployeeId: "50001", confirmedAt: 1, baseline });
  });

  it("unarchived: their own next job clears it too, without waiting for the recheck", async () => {
    await hold([1]);
    const w = world([1]);
    w.archived.add(1);
    await w.recheck();
    w.archived.clear();

    await runSyncJob({ reason: "approval", ctUserId: 1, eventTimestamp: w.now() + 1 }, w.deps);
    expect(await store.listArchived()).toEqual([]);
  });

  it("unarchived, then an edit: the sweep doesn't queue a second job beside the one that's running", async () => {
    // A confirmed new hire skips the Pre-create check, so two jobs at once could create them twice.
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: null, confirmedAt: 1 });
    await store.writeOnboardingState([{ id: 1001, userId: 1, status: "completed", isWaitingApproval: false }], 1);
    await store.markLinksQueued([1]);
    const w = world([1]);
    w.archived.add(1);
    await runSyncJob({ reason: "approval", ctUserId: 1, eventTimestamp: 5 }, w.deps);

    w.archived.clear();
    w.ehDown = true; // The job is still going: it will be retried.
    expect(await runSyncJob({ reason: "profile_update", ctUserId: 1, eventTimestamp: 6 }, w.deps)).toMatchObject({ status: "retry" });
    expect(await store.listArchived()).toEqual([]);
    expect(await store.listUnsyncedLinks()).toEqual([]);
  });

  it("stays archived when Connecteam's user list can't be read", async () => {
    await hold([1]);
    const w = world([1]);
    w.archived.add(1);
    await w.recheck();
    w.archived.clear();
    w.usersDown = true;
    expect(await w.recheck()).toEqual([]);
    expect(await store.listArchived()).toEqual([1]);
  });

  it("keeps their place in the roster and the trial: the audit row replaces no earlier outcome", async () => {
    await release();
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "50001", confirmedAt: 1 });
    await env.DB.prepare("INSERT INTO link_trial (ct_user_id, after_log_id) VALUES (1, 0)").run();
    const w = world([1, 2]);
    await runSyncJob({ reason: "link", ctUserId: 1, eventTimestamp: 5 }, w.deps); // blocked
    w.archived.add(1).add(2);
    await runSyncJob({ reason: "link", ctUserId: 1, eventTimestamp: 6 }, w.deps);
    await runSyncJob({ reason: "approval", ctUserId: 2, eventTimestamp: 6 }, w.deps); // never synced

    expect((await audit(1)).map((r) => r.outcome)).toEqual(["collision", "archived"]);
    expect((await store.listRosterRows()).map((r) => [r.ctUserId, r.latestOutcome])).toEqual([[1, "collision"]]);
    expect((await store.readLinkList()).people[0]).toMatchObject({ trialOutcome: "collision", archived: true });
  });

  it("clears more people at once than D1 takes parameters", async () => {
    const ids = range(1, 150);
    for (const id of ids) await store.markArchived(id, 1);
    await store.requeueUnarchived(ids);
    expect(await store.listArchived()).toEqual([]);
  });
});

describe("other ways a Held person's job ends (#263)", () => {
  const order = () => store.listHeldLinks();

  it("a retry keeps their place; once it dead-letters they move to the back", async () => {
    await hold([1, 2]);
    const w = world([1, 2]);
    w.ehDown = true;
    const job: SyncJob = { reason: "approval", ctUserId: 1, eventTimestamp: w.now() };
    expect(await runSyncJob(job, w.deps)).toMatchObject({ status: "retry" });
    expect(await order()).toEqual([1, 2]);

    await dispatchBatch({ queue: DLQ, messages: [{ body: job, attempts: 1, ack() {}, retry() {} }] }, w.deps, DLQ);
    expect(await order()).toEqual([2, 1]);
  });

  it("a blocked pair's alert still goes out once a week, not once a run", async () => {
    await hold([1]);
    await release();
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "50001", confirmedAt: 1 });
    const w = world([1]);
    for (const _ of range(1, 3)) expect(await w.recheck()).toEqual([1]);
    expect(w.alerts).toHaveLength(1);
  });
});
