/** Leave balances inside the Worker, next to onboarding (ADR-0017): the queue, the cron, alerts and /health. */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index.js";
import { SyncStore } from "../../src/db/store.js";
import type { Env, SyncJob } from "../../src/env.js";
import { handleLeaveBatch, type LeaveJob } from "../../src/leave/queue.js";
import { fakeApi } from "../support/leave-api.js";
import { answerFrom, world, type World } from "../support/leave-world.js";
import { loggedText } from "../support/logged.js";
import { saveSql } from "../../scripts/lib/saved-settings.js";
import leaveTypes from "../fixtures/leave-types.json" with { type: "json" };

const LEAVE = "eh-payroll-sync-leave-queue";
const LEAVE_DLQ = "eh-payroll-sync-leave-dlq";
const store = new SyncStore(env.DB);

function leaveEnv(mode: string | undefined, send = vi.fn(async () => {})) {
  const settings = {
    ...env,
    CT_API_KEY: "ct", EH_API_KEY: "eh", EH_BUSINESS_ID: "555", CT_ONBOARDING_PACK_ID: "5474",
    CT_CUSTOM_PUBLISHER_ID: "9", ADMIN_CONNECTEAM_CHANNEL_ID: "admin",
    LEAVE_QUEUE: { sendBatch: send },
    // Always set: the test runner puts this clone's own .dev.vars in `env`, and update.sh runs these tests on live clones.
    LEAVE_SYNC: mode,
  } as unknown as Env;
  return { settings, send };
}

function batchOf(queue: string, bodies: unknown[], attempts = 1) {
  const messages = bodies.map((body, i) => ({ id: String(i), timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() }));
  return { queue, messages, ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<SyncJob> & { messages: typeof messages };
}

/** Connecteam's chat, users and onboarding, on top of the leave world. */
function api(w: World = world()) {
  const texts: string[] = [];
  const own = w.intercept;
  w.intercept = (call) => {
    const answer = own(call);
    if (answer) return answer;
    if (call.url.pathname.startsWith("/chat/")) {
      texts.push((call.body as { text: string }).text);
      return { body: { data: null } };
    }
    if (call.url.pathname === "/users/v1/users") {
      return { body: { data: { users: [{ userId: Number(call.url.searchParams.get("userIds")), firstName: "Jane", lastName: "Doe" }] } } };
    }
    if (call.url.pathname.startsWith("/onboarding/")) return { body: { data: { assignments: [] } } };
    return undefined;
  };
  const fake = fakeApi(answerFrom(w));
  vi.stubGlobal("fetch", fake.fetchImpl);
  return { w, texts, calls: fake.calls };
}

const linked = (ctUserId: number, ehEmployeeId: string) =>
  store.saveEmployeeLink({ ctUserId, ehEmployeeId, lastSyncedTs: 1, lastPayloadHash: null, lastOutcome: "ok" });
const rows = async (sql: string) => (await env.DB.prepare(sql).all()).results;
const fast = { paceMs: 0 };
const runJob = (settings: Env, ctUserIds: number[], attempts = 1) => {
  const batch = batchOf(LEAVE, [{ ctUserIds }], attempts);
  return handleLeaveBatch(batch as unknown as MessageBatch<LeaveJob>, settings, fast).then(() => batch.messages[0]!);
};

beforeEach(async () => {
  await env.DB.batch(
    ["employee_map", "sync_meta", "sync_log", "leave_person", "leave_alert", "onboarding_state", "client_settings"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  await linked(1001, "501");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a leave job", () => {
  it("goes from the Worker's queue to a set balance, without touching onboarding", async () => {
    const { w } = api();
    const batch = batchOf(LEAVE, [{ ctUserIds: [1001] }]);
    await worker.queue(batch, leaveEnv("on").settings);
    expect(w.shown).toEqual({ "type-annual": { 1001: 40 }, "type-personal": { 1001: 20 } });
    expect(batch.messages[0]!.ack).toHaveBeenCalled();
    expect(await rows("SELECT ct_user_id, result FROM leave_person")).toEqual([{ ct_user_id: 1001, result: "ok" }]);
    expect(await rows("SELECT * FROM sync_log")).toEqual([]);
    expect(await store.readMeta(["acked_total"])).toEqual({ acked_total: 0 });
  });

  it("is thrown away while leave is off, whichever leave queue it came from", async () => {
    const { calls } = api();
    for (const queue of [LEAVE, LEAVE_DLQ]) {
      const batch = batchOf(queue, [{ ctUserIds: [1001] }]);
      await worker.queue(batch, leaveEnv(undefined).settings);
      expect(batch.messages[0]!.ack).toHaveBeenCalled();
      expect(batch.messages[0]!.retry).not.toHaveBeenCalled();
    }
    expect(calls).toEqual([]);
    expect(await rows("SELECT * FROM leave_person")).toEqual([]);
    expect(await rows("SELECT * FROM sync_log")).toEqual([]);
  });

  it("an onboarding job never reaches leave", async () => {
    const { calls } = api();
    const batch = batchOf("eh-payroll-sync-queue", [{ reason: "profile_update", ctUserId: 77, eventTimestamp: 1 }]);
    await worker.queue(batch, leaveEnv("on").settings);
    expect(calls.some((c) => c.url.pathname.startsWith("/time-off/"))).toBe(false);
    expect(await rows("SELECT * FROM leave_person")).toEqual([]);
  });

  it("writes nothing in preview", async () => {
    const { calls } = api();
    const message = await runJob(leaveEnv("preview").settings, [1001]);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(message.ack).toHaveBeenCalled();
  });

  it("is tried again after a failure, waiting longer each time", async () => {
    const w = world();
    w.intercept = () => ({ status: 503 });
    api(w);
    const { settings } = leaveEnv("on");
    const waits: unknown[] = [];
    for (const attempt of [1, 2, 5]) {
      const message = await runJob(settings, [1001], attempt);
      expect(message.ack).not.toHaveBeenCalled();
      waits.push(message.retry.mock.calls[0]![0]);
    }
    expect(waits).toEqual([{ delaySeconds: 30 }, { delaySeconds: 60 }, { delaySeconds: 480 }]);
    expect(await rows("SELECT result FROM leave_person")).toEqual([{ result: "failed" }]);
  });

  it("isn't tried again when Connecteam's day is running low: the next hourly run is soon enough", async () => {
    const w = world();
    const soon = String(Date.now() / 1000 + 3600);
    const headers = {
      "x-ratelimit-minute-remaining": "90", "x-ratelimit-minute-reset": soon,
      "x-ratelimit-day-limit": "10000", "x-ratelimit-day-remaining": "2000", "x-ratelimit-day-reset": soon,
    };
    w.intercept = (c) => (c.url.pathname.includes("/balances") ? { body: { data: { balances: [] } }, headers } : undefined);
    api(w);
    const message = await runJob(leaveEnv("on").settings, [1001]);
    expect(message.ack).toHaveBeenCalled();
    expect((await store.readMeta(["leave_paused_at"])).leave_paused_at).toBeGreaterThan(0);
  });

  it("logs counts and IDs, never hours or names, whatever the time is", async () => {
    // A time that contains the hours looked for below.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T09:20:43.217Z") });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const w = world({ ehBalance: { 501: { 701: 43.21, 704: 20 } } });
    api(w);
    await runJob(leaveEnv("on").settings, [1001]);
    const lines = loggedText(log);
    expect(lines).toContain('"evt":"leave_refresh"');
    expect(lines).not.toMatch(/43\.21|Jane/);
  });
});

describe("the alert for time off approved in Connecteam", () => {
  const request = { id: "r-1", userId: 1001, policyTypeId: "type-annual", startDate: "2027-03-01", endDate: "2027-03-02", hours: 15.2 };
  const upcoming = () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    return { ...request, startDate: day(20), endDate: day(21) };
  };

  it("names the person and dates, once", async () => {
    const r = upcoming();
    const { texts } = api(world({ requests: [r] }));
    const { settings } = leaveEnv("on");
    await runJob(settings, [1001]);
    await runJob(settings, [1001]);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("Jane Doe");
    expect(texts[0]).toContain(`${r.startDate} to ${r.endDate}`);
    expect(texts[0]!.length).toBeLessThanOrEqual(500);
  });

  it("is one message for many, and stays inside Connecteam's length", async () => {
    const { texts } = api(world({ requests: Array.from({ length: 12 }, (_, i) => ({ ...upcoming(), id: `r-${i}` })) }));
    await runJob(leaveEnv("on").settings, [1001]);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("and 8 more");
    expect(texts[0]!.length).toBeLessThan(500);
  });

  it("keeps its ending, however long the names are", async () => {
    const w = world({ requests: Array.from({ length: 120 }, (_, i) => ({ ...upcoming(), id: `r-${i}` })) });
    const user = { userId: 1001, firstName: "Alexandria-Josephine", lastName: "Montgomery-Featherstonehaugh" };
    w.intercept = (c) => (c.url.pathname === "/users/v1/users" ? { body: { data: { users: [user] } } } : undefined);
    const { texts } = api(w);
    await runJob(leaveEnv("on").settings, [1001]);
    expect(texts[0]).toContain("116 more");
    expect(texts[0]).toMatch(/taken off the balance they see in Connecteam\.$/);
  });

  it.each(["/users/v1/users", "/chat/"])("comes with the next run when the connection is cut on %s", async (path) => {
    const w = world({ requests: [upcoming()] });
    let cut = true;
    w.intercept = (c) => (cut && c.url.pathname.startsWith(path) ? "cut" : undefined);
    const { texts } = api(w);
    const { settings } = leaveEnv("on");
    await runJob(settings, [1001]);
    cut = false;
    await runJob(settings, [1001]);
    expect(texts).toHaveLength(1);
  });

  it("comes with the next run when it couldn't be sent", async () => {
    const w = world({ requests: [upcoming()] });
    let chatDown = true;
    w.intercept = (c) => (chatDown && c.url.pathname.startsWith("/chat/") ? { status: 500 } : undefined);
    const { texts } = api(w);
    const { settings } = leaveEnv("on");
    expect((await runJob(settings, [1001])).ack).toHaveBeenCalled();
    chatDown = false;
    await runJob(settings, [1001]);
    expect(texts).toHaveLength(1);
  });

  it("gives way to onboarding: with 25% of Connecteam's day left it waits for a later run", async () => {
    const w = world({ requests: [upcoming()] });
    let dayLeft = 2500;
    const reset = String(Date.now() / 1000 + 3600);
    // Only the write says so: earlier, the refresh itself would have paused.
    w.intercept = (c) =>
      c.method === "PUT"
        ? { body: { data: {} }, headers: { "x-ratelimit-minute-remaining": "90", "x-ratelimit-minute-reset": reset, "x-ratelimit-day-limit": "10000", "x-ratelimit-day-remaining": String(dayLeft), "x-ratelimit-day-reset": reset } }
        : undefined;
    const { texts, calls } = api(w);
    // One leave type to write, so the write is the last call before the alert.
    w.shown["type-personal"]![1001] = 20;
    const { settings } = leaveEnv("on");
    await runJob(settings, [1001]);
    expect(texts).toEqual([]);
    expect(calls.filter((c) => c.url.pathname === "/users/v1/users")).toEqual([]);
    dayLeft = 9000;
    await runJob(settings, [1001]);
    expect(texts).toHaveLength(1);
  });

  it("isn't sent in preview, or it would be missing once leave is on", async () => {
    const { texts } = api(world({ requests: [upcoming()] }));
    await runJob(leaveEnv("preview").settings, [1001]);
    expect(texts).toEqual([]);
    expect(await rows("SELECT * FROM leave_alert")).toEqual([]);
  });
});

describe("leave jobs that used up their retries", () => {
  it("raise one alert for all of them, count apart from onboarding's, and are always acked", async () => {
    const { texts } = api();
    const { settings } = leaveEnv("on");
    const first = batchOf(LEAVE_DLQ, [{ ctUserIds: [1001] }, { ctUserIds: [1002] }]);
    await worker.queue(first, settings);
    await worker.queue(batchOf(LEAVE_DLQ, [{ ctUserIds: [1003] }]), settings);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/leave balances/i);
    expect(texts[0]).toMatch(/onboarding uses the same keys/i); // A wrong EH key stops both.
    for (const message of first.messages) expect(message.ack).toHaveBeenCalled();
    expect(await store.readMeta(["leave_dl_total", "dl_total"])).toEqual({ leave_dl_total: 3, dl_total: 0 });
    expect(await rows("SELECT * FROM sync_log")).toEqual([]);
  });
});

describe("leave types saved in the database (#305)", () => {
  const save = async (value: unknown) => {
    for (const sql of saveSql("leave_types", value, 1)) await env.DB.prepare(sql).run();
  };

  it("are the ones used, not those built in", async () => {
    const { w } = api();
    await save({ pairs: leaveTypes.pairs.slice(0, 1) });
    await runJob(leaveEnv("on").settings, [1001]);
    expect(w.shown).toEqual({ "type-annual": { 1001: 40 }, "type-personal": { 1001: 0 } });
  });

  it.each([
    ["missing", "DELETE FROM client_settings"],
    ["not JSON", "UPDATE client_settings SET value = '{'"],
    ["no use", `UPDATE client_settings SET value = '{"pairs":[]}'`],
  ])("that are %s change nothing, and the alert and /health say so", async (_, sql) => {
    const { calls, texts } = api();
    await save(leaveTypes);
    await env.DB.prepare(sql).run();
    const message = await runJob(leaveEnv("on").settings, [1001]);
    expect(message.retry).toHaveBeenCalled();
    expect(calls).toEqual([]);

    await worker.queue(batchOf(LEAVE_DLQ, [{ ctUserIds: [1001] }], 5), leaveEnv("on").settings);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("leave types");
    expect(texts[0]).toContain("npm run save-settings");
    expect(texts[0]!.length).toBeLessThanOrEqual(500);

    const response = await worker.fetch(new Request("https://w.example/health"), leaveEnv("on").settings, createExecutionContext());
    expect(((await response.json()) as { leave: { leaveTypes: string } }).leave.leaveTypes).toContain("The Leave type mapping can't be used.");
  });
});

describe("the hourly run, in the cron", () => {
  const tick = async (settings: Env) => {
    const ctx = createExecutionContext();
    await worker.scheduled({} as ScheduledController, settings);
    await waitOnExecutionContext(ctx);
  };

  it("queues everyone in groups of 25, once an hour", async () => {
    api();
    for (let i = 2; i <= 30; i++) await linked(1000 + i, String(500 + i));
    const { settings, send } = leaveEnv("on");
    await tick(settings);
    await tick(settings);
    expect(send).toHaveBeenCalledTimes(1);
    const jobs = (send.mock.calls as unknown as Array<[Array<{ body: LeaveJob }>]>)[0]![0].map((m) => m.body.ctUserIds);
    expect(jobs.map((ids) => ids.length)).toEqual([25, 5]);
    expect(new Set(jobs.flat()).size).toBe(30);

    await store.setMarker("leave_hourly_at", Date.now() - 60 * 60 * 1000);
    await tick(settings);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does nothing while leave is off", async () => {
    api();
    const { settings, send } = leaveEnv("off");
    await tick(settings);
    expect(send).not.toHaveBeenCalled();
    expect(await rows("SELECT key FROM sync_meta WHERE key LIKE 'leave%'")).toEqual([]);
  });

  it("a failure doesn't stop the approval sweep, and is tried again next minute", async () => {
    api();
    const { settings, send } = leaveEnv("on", vi.fn(async () => Promise.reject(new Error("queue down"))));
    await tick(settings);
    await tick(settings);
    expect((await store.readMeta(["last_sweep_ok_at"])).last_sweep_ok_at).toBeGreaterThan(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a missing queue doesn't stop the approval sweep either", async () => {
    api();
    const { LEAVE_QUEUE: _gone, ...settings } = leaveEnv("on").settings;
    await tick(settings as Env);
    expect((await store.readMeta(["last_sweep_ok_at"])).last_sweep_ok_at).toBeGreaterThan(0);
  });
});

describe("/health", () => {
  const health = async (settings: Env) => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request("https://w.example/health"), settings, ctx);
    await waitOnExecutionContext(ctx);
    return (await res.json()) as Record<string, any>;
  };

  it("says nothing about leave while it's off", async () => {
    expect(await health(leaveEnv(undefined).settings)).not.toHaveProperty("leave");
  });

  it("shows how the last refreshes went", async () => {
    api();
    const { settings } = leaveEnv("preview");
    await runJob(settings, [1001]);
    await worker.queue(batchOf(LEAVE_DLQ, [{ ctUserIds: [1001] }]), settings);
    const { leave, ops } = await health(settings);
    expect(leave).toMatchObject({ mode: "preview", leaveTypes: "ok", deadLettered: 1, people: { ok: 1 }, lastHourlyRunAt: null, pausedAt: null });
    expect(Date.parse(leave.lastRefreshAt)).toBeGreaterThan(0);
    expect(ops).toMatchObject({ deadLettered: 0, queueBacklog: 0 });
  });

  it("doesn't count a refresh that failed as the last one", async () => {
    const w = world();
    w.intercept = () => ({ status: 503 });
    api(w);
    const { settings } = leaveEnv("on");
    await runJob(settings, [1001]);
    expect((await health(settings)).leave).toMatchObject({ people: { failed: 1 }, lastRefreshAt: null });
  });

  it("a leave fault never makes the sync itself unhealthy", async () => {
    api();
    const { settings } = leaveEnv("on");
    const before = await health(settings);
    await worker.queue(batchOf(LEAVE_DLQ, [{ ctUserIds: [1001] }]), settings);
    expect((await health(settings)).ok).toBe(before.ok);
  });
});
