import { describe, it, expect, beforeEach } from "vitest";
import { watch, REMIND_AFTER_MS, RETRY_AFTER_MS, type State, type WatchDeps } from "../src/watch.js";

const MINUTE = 60_000;
let clock: number;
let saved: State | null;
let said: string[];
let waits: number[];
let answers: Array<"up" | "down" | "broken">;
let webhookUp: boolean;
let storeUp: boolean;

/** Each fetch takes the next answer; the last one repeats. */
const deps: WatchDeps = {
  healthUrl: "https://sync.test/health",
  fetch: async () => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer === "down") throw new Error("no route");
    const ops = { lastSweepOkAt: new Date(clock).toISOString(), broken: answer === "broken" ? 2 : 0 };
    return new Response(JSON.stringify({ ok: true, ops }));
  },
  store: {
    load: async () => {
      if (!storeUp) throw new Error("kv down");
      return saved;
    },
    save: async (state) => void (saved = state),
  },
  say: async (text) => {
    if (!webhookUp) throw new Error("webhook down");
    said.push(text);
  },
  now: () => new Date(clock),
  wait: async (ms) => void waits.push(ms),
};

const run = (...next: typeof answers) => {
  answers = next;
  return watch(deps);
};

beforeEach(() => {
  clock = Date.parse("2027-01-04T00:00:00Z");
  saved = { ok: true };
  said = [];
  waits = [];
  webhookUp = true;
  storeUp = true;
});

describe("watch", () => {
  it("says it's on the first time, then stays quiet while the sync is healthy", async () => {
    saved = null;
    await run("up");
    await run("up");
    expect(said).toEqual(["eh-payroll-sync health watch is on. First check: healthy."]);
  });

  it("looks twice, so one dropped request says nothing", async () => {
    await run("down", "up");
    expect(waits).toEqual([RETRY_AFTER_MS]);
    expect(said).toEqual([]);
  });

  it("says a failure once, not on every run", async () => {
    for (let i = 0; i < 6; i++) {
      await run("down");
      clock += 10 * MINUTE;
    }
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("didn't answer");
  });

  it("reports a failure on the first run too", async () => {
    saved = null;
    await run("down");
    expect(said[0]).toContain("needs a look");
  });

  it("speaks up again when the problem changes, and keeps the start time", async () => {
    await run("down");
    const start = clock;
    clock += 10 * MINUTE;
    await run("broken");
    expect(said).toHaveLength(2);
    expect(said[1]).toContain("2 employee records");
    expect(saved).toMatchObject({ problem: "broken_records", since: start });
  });

  it("reminds once a day while it lasts", async () => {
    await run("down");
    clock += REMIND_AFTER_MS - MINUTE;
    await run("down");
    expect(said).toHaveLength(1);
    clock += MINUTE;
    await run("down");
    expect(said).toHaveLength(2);
    expect(said[1]).toContain("Still failing after 24 hours");
    clock += 10 * MINUTE;
    await run("down");
    expect(said).toHaveLength(2);
  });

  it("says when it's over, and for how long it lasted", async () => {
    await run("down");
    clock += 40 * MINUTE;
    await run("up");
    expect(said[1]).toBe("eh-payroll-sync is healthy again, after about 40 minutes.");
    expect(saved).toEqual({ ok: true });
  });

  it("tries again next run when the message couldn't be sent", async () => {
    webhookUp = false;
    await expect(run("down")).rejects.toThrow("webhook down");
    expect(saved).toEqual({ ok: true });
    webhookUp = true;
    await run("down");
    expect(said).toHaveLength(1);
  });

  it("still reports a failure when the saved state can't be read, and stays quiet when healthy", async () => {
    storeUp = false;
    await expect(run("down")).rejects.toThrow("saved state");
    expect(said).toHaveLength(1);
    await expect(run("up")).rejects.toThrow("saved state");
    expect(said).toHaveLength(1);
  });
});
