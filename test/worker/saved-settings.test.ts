/** The Worker runs on the settings saved in its own database (#305, ADR-0019). Real D1, made-up people. */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index.js";
import type { Env, SyncJob } from "../../src/env.js";
import { readFieldMap } from "../../src/mapping/loader.js";
import { saveSql } from "../../scripts/lib/saved-settings.js";
import builtInMap from "../fixtures/demo-field-map.json" with { type: "json" };
import { syntheticUser } from "../fixtures/connecteam-user.js";

const QUEUE = "eh-payroll-sync-queue";
const PERSON = syntheticUser.userId;

/** Set here, never read from `env`: the test runner puts a live clone's own .dev.vars there. */
const settings = {
  ...env,
  CT_API_KEY: "ct", EH_API_KEY: "eh", CT_WEBHOOK_SECRET: "wh", BASELINE_KEY: "b".repeat(64),
  EH_BUSINESS_ID: "555", CT_ONBOARDING_PACK_ID: "5474", CT_CUSTOM_PUBLISHER_ID: "9", ADMIN_CONNECTEAM_CHANNEL_ID: "admin",
  FIELD_MAP_CLIENT: "", LEAVE_SYNC: "off", INTEGRATOR_ALERT_URL: "",
} as unknown as Env;

interface Call {
  method: string;
  url: string;
  body: unknown;
}
let calls: Call[];
/** What EH holds for the person: nobody, until they're created. */
let inEh: Record<string, unknown> | null;
let chatDown = false;

const toEh = () => calls.filter((c) => c.url.includes("yourpayroll"));
const alerts = () => calls.filter((c) => c.url.includes("/chat/")).map((c) => (c.body as { text: string }).text);

/** Connecteam has the one person, already approved. EH answers 404 until they're created, as the real one does. */
function answer({ method, url, body }: Call): Response {
  if (url.includes("yourpayroll")) {
    if (method === "POST") {
      inEh = { ...(body as object), id: 77, status: "Active" };
      return Response.json({ id: 77, status: "Active" });
    }
    if (url.includes("$filter")) return Response.json([]);
    return inEh ? Response.json(inEh) : new Response("", { status: 404 });
  }
  if (url.includes("/chat/") && chatDown) return new Response("", { status: 500 });
  if (url.includes("/users/v1/users")) return Response.json({ data: { users: [syntheticUser] } });
  if (url.includes("/onboarding/")) {
    return Response.json({ data: { assignments: [{ id: 1, userId: PERSON, status: "completed", isWaitingApproval: false }] } });
  }
  return Response.json({ data: {} });
}

async function reset() {
  calls = [];
  inEh = null;
  chatDown = false;
  await env.DB.batch(["sync_meta", "employee_map", "sync_log", "pending_link", "onboarding_state", "notice_rollup", "client_settings"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

beforeEach(async () => {
  await reset();
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return answer(call);
  });
});
afterEach(() => vi.unstubAllGlobals());

async function save(key: "field_map" | "leave_types", value: unknown) {
  for (const sql of saveSql(key, value, 1_700_000_000_000)) await env.DB.prepare(sql).run();
}

async function sync(attempts = 1, queue = QUEUE) {
  await env.DB.prepare("INSERT OR IGNORE INTO onboarding_state VALUES (1, ?, 'completed', 0, 1)").bind(PERSON).run();
  const body: SyncJob = { reason: "approval", ctUserId: PERSON, eventTimestamp: 1_700_000_000_000 };
  const message = { id: "1", timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() };
  await worker.queue({ queue, messages: [message], ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<SyncJob>, settings);
  return message;
}

const withConstant = (value: string) => ({ ...builtInMap, rules: { ...builtInMap.rules, constants: { workType: value } } });

describe("the field map the sync uses", () => {
  it("sends exactly the same once the built-in map is saved", async () => {
    await sync();
    const before = calls;
    expect(before.some((c) => c.method === "POST" && c.url.includes("yourpayroll"))).toBe(true);

    await reset();
    await save("field_map", builtInMap);
    await sync();
    expect(calls).toEqual(before);
  });

  it("is the saved one, not the one built in", async () => {
    await save("field_map", withConstant("Saved in the database"));
    await sync();
    expect(JSON.stringify(toEh())).toContain("Saved in the database");
  });
});

const cron = async () => {
  const ctx = createExecutionContext();
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} }, settings);
  await waitOnExecutionContext(ctx);
};
const health = async () => {
  const response = await worker.fetch(new Request("https://w.example/health"), settings, createExecutionContext());
  return { status: response.status, body: (await response.json()) as { ok: boolean; fieldMap: string } };
};
const run = (sql: string) => env.DB.prepare(sql).run();

describe.each([
  ["has gone missing", () => run("DELETE FROM client_settings"), /missing/],
  ["isn't valid JSON", () => run("UPDATE client_settings SET value = '{\"client\":'"), /isn't valid JSON/],
  ["breaks the schema", () => run(`UPDATE client_settings SET value = '{"client":"self"}'`), /connecteam: Required/],
])("when the saved field map %s", (_, breakIt, reason) => {
  beforeEach(async () => {
    await save("field_map", builtInMap);
    await breakIt();
  });

  it("sends nothing to EH and keeps the job for later", async () => {
    const message = await sync();
    expect(toEh()).toEqual([]);
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledTimes(1);
  });

  it("tells the admin channel why, once, and leaves new approvals for when it's fixed", async () => {
    const send = vi.spyOn(settings.SYNC_QUEUE, "sendBatch");
    await cron();
    await cron();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatch(reason);
    expect(alerts()[0]).toContain("Nothing is being sent to Employment Hero");
    expect(send).not.toHaveBeenCalled();

    await save("field_map", builtInMap);
    await cron();
    expect(send.mock.calls.flatMap(([jobs]) => [...jobs]).map((j) => j.body)).toMatchObject([{ reason: "approval", ctUserId: PERSON }]);
    send.mockRestore();
  });

  it("isn't healthy, and /health says why", async () => {
    const { status, body } = await health();
    expect(status).toBe(503);
    expect(body.fieldMap).toMatch(reason);
  });
});

describe("the alert that the sync has stopped", () => {
  beforeEach(async () => {
    await save("field_map", builtInMap);
    await run("DELETE FROM client_settings");
  });

  it("is tried again next minute when it couldn't be sent", async () => {
    chatDown = true;
    await cron();
    chatDown = false;
    calls = [];
    await cron();
    expect(alerts()).toHaveLength(1);
  });

  it("goes out again when the map breaks again after a fix", async () => {
    await cron();
    await save("field_map", builtInMap);
    await cron();
    await run("DELETE FROM client_settings");
    calls = [];
    await cron();
    expect(alerts()).toHaveLength(1);
  });

  it("keeps what to do next, however much is wrong with the map", async () => {
    await save("field_map", { ...builtInMap, fields: builtInMap.fields.map(() => ({ eh: "x".repeat(40) })) });
    await cron();
    expect(alerts()[0]!.length).toBeLessThanOrEqual(500);
    expect(alerts()[0]).toContain("npm run save-settings");
  });
});

describe("a job held because the field map can't be used", () => {
  beforeEach(async () => {
    await save("field_map", builtInMap);
    await run("DELETE FROM client_settings");
  });

  it("is kept most of a day before it's given up", async () => {
    let seconds = 0;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const [options] = (await sync(attempt)).retry.mock.calls[0] as [{ delaySeconds: number }];
      seconds += options.delaySeconds;
      expect(options.delaySeconds).toBeLessThanOrEqual(12 * 60 * 60); // Cloudflare's longest delay.
    }
    expect(seconds).toBeGreaterThan(16 * 60 * 60);
  });

  it("still names the person to the admin once it is given up", async () => {
    const message = await sync(1, "eh-payroll-sync-dlq");
    expect(alerts()[0]).toContain("Sam Rivera");
    expect(message.ack).toHaveBeenCalled();
  });
});

it("retries soon, without the alert, when the database can't be read for a moment", async () => {
  const broken = { ...settings, DB: { prepare: () => { throw new Error("D1_ERROR: made-up blip"); } } } as unknown as Env;
  const message = { id: "1", timestamp: new Date(), body: { reason: "approval", ctUserId: PERSON, eventTimestamp: 1 }, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await worker.queue({ queue: QUEUE, messages: [message], ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<SyncJob>, broken);
  expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  expect(calls).toEqual([]);
});

it("doesn't take a map being saved for the first time right now for one that went missing", async () => {
  // The save lands just after the first read finds nothing.
  let first = true;
  const DB = {
    prepare: (sql: string) => ({
      all: async () => {
        const result = await env.DB.prepare(sql).all();
        if (first) await save("field_map", builtInMap);
        first = false;
        return result;
      },
    }),
  };
  await expect(readFieldMap(DB)).resolves.toMatchObject({ client: "self" });
});

it("runs on the built-in map in a database from before the settings table", async () => {
  await run("ALTER TABLE client_settings RENAME TO put_aside");
  try {
    await sync();
    expect(toEh().some((c) => c.method === "POST")).toBe(true);
  } finally {
    await run("ALTER TABLE put_aside RENAME TO client_settings");
  }
});
