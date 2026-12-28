import { describe, expect, it } from "vitest";
import { registerLeaveWebhook, removeLeaveWebhook } from "../scripts/lib/leave-webhook.js";
import { fakeApi, type Answer, type Call } from "./support/leave-api.js";

const WORKER = "https://eh-payroll-sync.client.workers.dev";
const HOOK = `${WORKER}/webhook/eh-leave`;
const SECRET = "hook-secret";
const EVENTS = ["LeaveRequestCreated", "LeaveRequestUpdated", "LeaveRequestApproved", "LeaveRequestDeclined", "LeaveRequestCancelled"];

interface Hook { id: string; webHookUri: string; secret: string; [key: string]: unknown }
const other: Hook = { id: "other", webHookUri: "https://someone-else.example/hook", secret: "their-secret" };
const ours: Hook = { id: "ours", webHookUri: HOOK, secret: "old-secret", filters: ["LeaveRequestApproved"], isPaused: true };

/** EH's registrations, and the Worker answering the test delivery. */
function setup(hooks: Hook[] = [], over: (call: Call) => Answer | undefined = () => undefined) {
  const registered = structuredClone(hooks);
  const fake = fakeApi((call) => {
    const special = over(call);
    if (special) return special;
    if (call.url.href === HOOK) return { status: 202, body: { ok: true } };
    const id = /webhookregistrations\/(.+)$/.exec(call.url.pathname)?.[1];
    const at = registered.findIndex((one) => one.id === id);
    if (call.method === "GET") return { body: registered };
    if (call.method === "POST" && !id) registered.push({ ...(call.body as Hook), id: "new" });
    else if (call.method === "PUT" && at >= 0) registered[at] = { ...(call.body as Hook), id: id! };
    else if (call.method === "DELETE" && at >= 0) registered.splice(at, 1);
    else return { status: 404 };
    return { body: call.method === "POST" ? registered.at(-1) : "" };
  });
  const deps = { workerUrl: WORKER, secret: SECRET, ehApiKey: "eh-key", ehBusinessId: "555", fetchImpl: fake.fetchImpl };
  return { registered, deps, calls: fake.calls, writes: () => fake.calls.filter((c) => c.url.hostname !== new URL(WORKER).hostname && c.method !== "GET") };
}

describe("npm run leave:webhook", () => {
  it("registers all five leave events, signed with the sync's secret", async () => {
    const { deps, registered } = setup([other]);
    expect(await registerLeaveWebhook(deps)).toBe("registered");
    expect(registered).toHaveLength(2);
    expect(registered[0]).toEqual(other);
    expect(registered[1]).toMatchObject({ webHookUri: HOOK, secret: SECRET, filters: EVENTS, isPaused: false });
  });

  it("updates the sync's own registration instead of adding another, and leaves other people's alone", async () => {
    const { deps, registered } = setup([other, ours]);
    expect(await registerLeaveWebhook(deps)).toBe("updated");
    expect(registered).toHaveLength(2);
    expect(registered[0]).toEqual(other);
    expect(registered[1]).toMatchObject({ id: "ours", webHookUri: HOOK, secret: SECRET, filters: EVENTS, isPaused: false });
  });

  it("first proves the deployed sync takes a signed delivery, with one that's about nobody", async () => {
    const { deps, calls } = setup();
    await registerLeaveWebhook(deps);
    expect(calls[0]!.url.href).toBe(HOOK);
    expect(calls[0]!.headers.get("ms-signature")).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(calls[0]!.body).toEqual({ Notifications: [{ EmployeeId: 0, BusinessId: 0 }] });
  });

  it.each([
    [404, /leave balances are off/i],
    [401, /EH_WEBHOOK_SECRET.*isn't the one/],
    [500, /EH_WEBHOOK_SECRET.*isn't set/],
    [502, /answered 502/],
  ])("registers nothing when the sync answers %i, and says why", async (status, reason) => {
    const { deps, writes } = setup([], (call) => (call.url.href === HOOK ? { status } : undefined));
    await expect(registerLeaveWebhook(deps)).rejects.toThrow(reason);
    expect(writes()).toEqual([]);
  });

  it("never repeats what EH answered: it holds the secrets", async () => {
    const leaky = JSON.stringify([other]);
    for (const status of [200, 400]) {
      const { deps } = setup([], (call) => (call.url.hostname.includes("yourpayroll") ? { status, body: `oops ${leaky}` } : undefined));
      const error = await registerLeaveWebhook(deps).catch((e: Error) => e.message);
      expect(error).toMatch(/EH/);
      expect(error).not.toContain("their-secret");
    }
  });

  it("--remove takes out only the sync's own, even when the sync itself is gone", async () => {
    const { deps, registered } = setup([other, ours, { ...ours, id: "ours-2" }], (call) => (call.url.href === HOOK ? "drop" : undefined));
    expect(await removeLeaveWebhook(deps)).toBe(2);
    expect(registered).toEqual([other]);
    expect(await removeLeaveWebhook(deps)).toBe(0);
  });
});
