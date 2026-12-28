import { describe, it, expect } from "vitest";
import { checkHealth, SWEEP_STALE_MINUTES } from "../src/check.js";

const NOW = new Date("2027-01-04T00:00:00Z");
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000).toISOString();

const healthy = (ops: Record<string, unknown> = {}) => ({
  ok: true,
  ops: { lastSweepOkAt: minutesAgo(1), broken: 0, ...ops },
});

const check = (body: unknown, status = 200) =>
  checkHealth(
    "https://sync.test/health",
    async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
    NOW,
  );

describe("checkHealth", () => {
  it("passes a healthy sync", async () => {
    expect(await check(healthy())).toEqual({ ok: true });
  });

  it("fails when the sync doesn't answer", async () => {
    const result = await checkHealth("https://sync.test/health", async () => Promise.reject(new Error("dns")), NOW);
    expect(result).toMatchObject({ ok: false, problem: "unreachable" });
  });

  it("fails on any status but 200, with the status in the reason", async () => {
    expect(await check(healthy(), 503)).toMatchObject({ problem: "http", reason: expect.stringContaining("503") });
    expect(await check("", 302)).toMatchObject({ problem: "http" });
  });

  it("fails when the answer isn't JSON, or isn't an object", async () => {
    expect(await check("<html>")).toMatchObject({ problem: "not_ok" });
    expect(await check("null")).toMatchObject({ problem: "not_ok" });
  });

  it("fails unless ok is exactly true", async () => {
    expect(await check({ ...healthy(), ok: false })).toMatchObject({ problem: "not_ok" });
    expect(await check({ ...healthy(), ok: "true" })).toMatchObject({ problem: "not_ok" });
  });

  it("fails when the last sweep is missing, unreadable, or the counters are null", async () => {
    expect(await check(healthy({ lastSweepOkAt: null }))).toMatchObject({ problem: "no_sweep" });
    expect(await check(healthy({ lastSweepOkAt: "soon" }))).toMatchObject({ problem: "no_sweep" });
    expect(await check({ ok: true, ops: null })).toMatchObject({ problem: "no_sweep" });
  });

  it("allows a sweep up to the limit and fails one past it", async () => {
    expect(await check(healthy({ lastSweepOkAt: minutesAgo(SWEEP_STALE_MINUTES) }))).toEqual({ ok: true });
    expect(await check(healthy({ lastSweepOkAt: minutesAgo(SWEEP_STALE_MINUTES + 1) }))).toMatchObject({
      problem: "stale_sweep",
      reason: expect.stringContaining("16 minutes ago"),
    });
  });

  it("fails on broken employee records, and says how many", async () => {
    expect(await check(healthy({ broken: 1 }))).toMatchObject({ problem: "broken_records", reason: expect.stringMatching(/^1 employee record is/) });
    expect(await check(healthy({ broken: 3 }))).toMatchObject({ reason: expect.stringMatching(/^3 employee records are/) });
  });

  it("never repeats the response in the reason", async () => {
    const result = await check({ ok: false, fieldMap: "SECRET-DETAIL", ops: null });
    expect(JSON.stringify(result)).not.toContain("SECRET-DETAIL");
  });
});
