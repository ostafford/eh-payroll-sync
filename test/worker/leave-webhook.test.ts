/** `POST /webhook/eh-leave`, through the Worker's own fetch. Payload shape: docs/research/2026-12-28-eh-leave-webhook.md. */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index.js";
import { SyncStore } from "../../src/db/store.js";
import type { Env } from "../../src/env.js";
import { loggedText } from "../support/logged.js";

const SECRET = "hook-secret";
const notification = {
  Action: "LeaveRequestCreated", TotalHours: 7.6, HoursApplied: 0, Id: 9, EmployeeId: 501, LeaveCategoryId: 701,
  Employee: "Jane Doe", LeaveCategory: "Annual Leave", FromDate: "2027-01-04", ToDate: "2027-01-04",
  Notes: "Private note", Status: "Approved", AttachmentId: null, BusinessId: 555,
};
const delivery = (...notifications: unknown[]) => JSON.stringify({ Id: "d", Attempt: 1, Properties: {}, Notifications: notifications });

async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function deliver(body: string, opts: { signature?: string | null; settings?: Record<string, unknown>; send?: () => Promise<void> } = {}) {
  const send = vi.fn(opts.send ?? (async () => {}));
  const settings = {
    ...env, LEAVE_SYNC: "on", EH_BUSINESS_ID: "555", EH_WEBHOOK_SECRET: SECRET, LEAVE_QUEUE: { sendBatch: send }, ...opts.settings,
  } as unknown as Env;
  const signature = opts.signature === undefined ? await sign(body) : opts.signature;
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://w.example/webhook/eh-leave", { method: "POST", body, headers: signature === null ? {} : { "ms-signature": signature } }),
    settings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const queued = (send.mock.calls as unknown as Array<[Array<{ body: { ctUserIds: number[] } }>]>).flatMap(([jobs]) => jobs.map((j) => j.body.ctUserIds));
  return { status: res.status, json: await res.json(), queued };
}

let log: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  await env.DB.prepare("DELETE FROM employee_map").run();
  await env.DB.prepare("DELETE FROM sync_meta").run();
  for (const [ctUserId, ehEmployeeId] of [[1001, "501"], [1002, "502"]] as const) {
    await new SyncStore(env.DB).saveEmployeeLink({ ctUserId, ehEmployeeId, lastSyncedTs: 1, lastPayloadHash: null, lastOutcome: "ok" });
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("an EH leave delivery", () => {
  it("queues a refresh of that person", async () => {
    expect(await deliver(delivery(notification))).toEqual({ status: 202, json: { ok: true }, queued: [[1001]] });
  });

  it("is checked the way EH signs it, whatever the letter case", async () => {
    // Made with: printf '%s' "$body" | openssl dgst -sha256 -hmac hook-secret
    const body = '{"Notifications":[{"Action":"LeaveRequestCreated","EmployeeId":501,"BusinessId":555}]}';
    const hex = "de83e264632ceba078b0e3c7766b447c18faa4897389e3d0fbcd68b25af51a1b";
    expect((await deliver(body, { signature: `sha256=${hex}` })).status).toBe(202);
    expect((await deliver(body, { signature: `SHA256=${hex.toUpperCase()}` })).status).toBe(202);
  });

  it("queues each person once when it names several", async () => {
    const body = delivery(notification, { ...notification, EmployeeId: 502 }, notification);
    expect((await deliver(body)).queued).toEqual([[1001, 1002]]);
  });

  it("is accepted but does nothing for someone who isn't linked, or another business", async () => {
    for (const other of [{ EmployeeId: 999 }, { BusinessId: 556 }]) {
      expect(await deliver(delivery({ ...notification, ...other }))).toMatchObject({ status: 202, queued: [] });
    }
  });

  it("is refused without the right signature, before anything in it is read", async () => {
    const body = delivery(notification);
    const signatures = [null, "", "sha256=", "sha256=zz", await sign(body, "other"), await sign(`${body} `), (await sign(body)).slice(7)];
    for (const signature of signatures) {
      expect(await deliver(body, { signature })).toMatchObject({ status: 401, queued: [] });
    }
    expect((await deliver("not json", { signature: "sha256=00" })).status).toBe(401);
  });

  it("answers 404 while leave is off, like an address that isn't there", async () => {
    const answer = await deliver(delivery(notification), { settings: { LEAVE_SYNC: "off" } });
    expect(answer).toEqual({ status: 404, json: { error: "not found" }, queued: [] });
  });

  it("is refused when the secret was never set", async () => {
    for (const secret of [undefined, " "]) {
      const settings = { EH_WEBHOOK_SECRET: secret };
      expect(await deliver(delivery(notification), { settings })).toMatchObject({ status: 500, queued: [] });
    }
  });

  it("asks EH to try again when the job can't be queued", async () => {
    const send = async () => Promise.reject(new Error("queue down"));
    expect((await deliver(delivery(notification), { send })).status).toBe(503);
  });

  it("with no recognisable employee is refused, and logged by shape only", async () => {
    for (const body of ["not json", "[]", "null", delivery(), delivery({ ...notification, EmployeeId: "Jane Doe" })]) {
      expect(await deliver(body)).toMatchObject({ status: 400, queued: [] });
    }
    expect(log.mock.calls.join("\n")).toContain("EmployeeId:string");
  });

  it("never has its contents logged, whatever the time is", async () => {
    // A time that contains the hours looked for below.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T09:20:27.677Z") });
    await deliver(delivery(notification));
    await deliver(delivery({ ...notification, EmployeeId: null }));
    expect(log.mock.calls.length).toBeGreaterThan(0);
    expect(loggedText(log)).not.toMatch(/Jane|Private note|7\.6/);
  });
});
