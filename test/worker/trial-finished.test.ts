/**
 * The "trial finished" message (#258, ADR-0018), against real local D1: once
 * every trial pair has linked or couldn't, one message says so.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index.js";
import { SyncStore } from "../../src/db/store.js";
import type { Env, SyncJob } from "../../src/env.js";
import { releaseLinkingSql, startTrialSql } from "../../scripts/lib/link-changes.js";
import { postTrialFinished } from "../../src/sync/trial-notice.js";

const store = new SyncStore(env.DB);
const run = (sql: string) => env.DB.batch(sql.split("\n").map((s) => env.DB.prepare(s)));

function channel(outcomes: Array<"ok" | "retryable"> = []) {
  const texts: string[] = [];
  return {
    texts,
    async sendChannelMessage(_id: string, text: string) {
      if (outcomes.shift() === "retryable") return { outcome: "retryable" as const, status: 429, detail: "rate limited" };
      texts.push(text);
      return { outcome: "ok" as const, data: null };
    },
  };
}
const tick = (ct: ReturnType<typeof channel>) => postTrialFinished({ store, ct, adminChannelId: "chan-1" });

const linked = (id: number) =>
  env.DB.batch([
    env.DB.prepare("INSERT INTO employee_map (ct_user_id, eh_employee_id, external_id, last_outcome, linked_at, updated_at) VALUES (?, ?, ?, 'ok', 900, 900)").bind(id, String(id), String(id)),
    env.DB.prepare("DELETE FROM pending_link WHERE ct_user_id = ?").bind(id),
  ]);
const outcome = (ctUserId: number, o: "collision" | "dead_letter") => store.appendSyncLog({ ctUserId, at: 901, outcome: o, detail: "x" });

beforeEach(async () => {
  await env.DB.batch(
    ["employee_map", "pending_link", "link_trial", "sync_meta", "sync_log", "onboarding_state"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  for (let id = 1; id <= 8; id++) await store.savePendingLink({ ctUserId: id, ehEmployeeId: String(id), confirmedAt: 1 });
});

describe("the trial finished message", () => {
  it("waits for the last trial pair, then posts once with the counts and how to release", async () => {
    const ct = channel();
    expect(await tick(ct)).toBe("none"); // not started
    await run(startTrialSql([1, 2, 3, 4, 5], 800));
    for (const id of [1, 2, 3]) await linked(id);
    await outcome(4, "collision");
    expect(await tick(ct)).toBe("none"); // 5 hasn't been tried
    await outcome(5, "dead_letter");

    expect(await tick(ct)).toBe("sent");
    expect(await tick(ct)).toBe("none");
    expect(ct.texts).toHaveLength(1);
    expect(ct.texts[0]).toContain("The linking trial has finished: 3 linked, 2 couldn't link.");
    expect(ct.texts[0]).toMatch(/link stage.*release the rest/s);
  });

  it("isn't posted again when a blocked trial pair is retried and links", async () => {
    const ct = channel();
    await run(startTrialSql([1, 2], 800));
    await linked(1);
    await outcome(2, "collision");
    await tick(ct);
    await linked(2);
    expect(await tick(ct)).toBe("none");
    expect(ct.texts).toHaveLength(1);
  });

  it("is sent on the next tick when Connecteam didn't take it", async () => {
    const ct = channel(["retryable"]);
    await run(startTrialSql([1], 800));
    await linked(1);
    expect(await tick(ct)).toBe("failed");
    expect(await tick(ct)).toBe("sent");
    expect(ct.texts).toHaveLength(1);
  });

  it("isn't posted once released: 5 pairs or fewer have no trial to report", async () => {
    const ct = channel();
    await run(startTrialSql([1], 800));
    await run(releaseLinkingSql(850));
    await linked(1);
    expect(await tick(ct)).toBe("none");
    expect(ct.texts).toEqual([]);
  });
});

describe("the Worker's cron, start to release (#258)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("queues nobody until started, then the trial only, says when it's finished, and queues the rest once released", async () => {
    const texts: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.startsWith("/onboarding/")) return Response.json({ data: { assignments: [] } });
      if (url.pathname.startsWith("/chat/")) {
        const body = init?.body ?? (input instanceof Request ? await input.text() : "{}");
        texts.push((JSON.parse(String(body)) as { text: string }).text);
        return Response.json({ data: null });
      }
      throw new Error(`unexpected call: ${url.pathname}`);
    });
    const queued: SyncJob[] = [];
    const settings = {
      ...env,
      CT_API_KEY: "ct", EH_API_KEY: "eh", EH_BUSINESS_ID: "555", CT_ONBOARDING_PACK_ID: "5474",
      CT_CUSTOM_PUBLISHER_ID: "9", ADMIN_CONNECTEAM_CHANNEL_ID: "admin",
      // Always set: the test runner puts this clone's own .dev.vars in `env`.
      LEAVE_SYNC: "off", INTEGRATOR_ALERT_URL: "", STATUS_DIGEST_DAY: String((new Date().getUTCDay() + 3) % 7),
      SYNC_QUEUE: { sendBatch: async (jobs: Array<{ body: SyncJob }>) => void queued.push(...jobs.map((j) => j.body)) },
    } as unknown as Env;
    await store.setMarker("last_recheck_at", Date.now());
    const cron = async () => {
      queued.length = 0;
      await worker.scheduled({} as ScheduledController, settings);
      return queued.map((j) => j.ctUserId);
    };

    expect(await cron()).toEqual([]);
    await run(startTrialSql([1, 2, 3, 4, 5], Date.now()));
    expect(await cron()).toEqual([1, 2, 3, 4, 5]);
    expect(await cron()).toEqual([]);
    for (const id of [1, 2, 3, 4, 5]) await linked(id);
    expect(texts).toEqual([]);
    expect(await cron()).toEqual([]);
    expect(await cron()).toEqual([]);
    expect(texts).toEqual([expect.stringContaining("5 linked, 0 couldn't link")]);
    await run(releaseLinkingSql(Date.now()));
    expect(await cron()).toEqual([6, 7, 8]);
  });
});
