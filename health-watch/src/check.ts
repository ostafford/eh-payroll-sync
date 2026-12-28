/**
 * One look at the sync's `GET /health`. The rules match
 * `.github/workflows/health-watch.yml`: HTTP 200, `ok: true`, a sweep that
 * succeeded in the last 15 minutes, and no broken employee records.
 *
 * A reason holds only statuses, counts and ages, never anything else from the
 * response, because it goes to a chat channel.
 */

/** The sweep runs every minute, so 15 minutes is a real stop, not a slow round. */
export const SWEEP_STALE_MINUTES = 15;
const TIMEOUT_MS = 15_000;

export type Problem = "unreachable" | "http" | "not_ok" | "no_sweep" | "stale_sweep" | "broken_records";

export type CheckResult = { ok: true } | { ok: false; problem: Problem; reason: string };

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const fail = (problem: Problem, reason: string): CheckResult => ({ ok: false, problem, reason });

export async function checkHealth(url: string, fetchImpl: Fetch, now: Date): Promise<CheckResult> {
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(url, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    text = await res.text();
  } catch {
    return fail("unreachable", "the sync didn't answer");
  }
  if (res.status !== 200) return fail("http", `the sync answered with HTTP ${res.status}, not 200`);

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail("not_ok", "the sync's answer couldn't be read");
  }
  return judge(body, now);
}

function judge(body: unknown, now: Date): CheckResult {
  const health = asRecord(body);
  if (health.ok !== true) return fail("not_ok", "the sync says it isn't healthy");

  // `ops` is null when the sync can't read its own counters.
  const ops = asRecord(health.ops);
  const sweptAt = typeof ops.lastSweepOkAt === "string" ? Date.parse(ops.lastSweepOkAt) : NaN;
  if (Number.isNaN(sweptAt)) return fail("no_sweep", "the sync doesn't say when it last checked for new approvals");

  const age = Math.floor((now.getTime() - sweptAt) / 60_000);
  if (age > SWEEP_STALE_MINUTES) {
    return fail("stale_sweep", `the sync last checked for new approvals ${age} minutes ago, and it should every minute`);
  }

  const broken = typeof ops.broken === "number" ? ops.broken : 0;
  if (broken > 0) {
    return fail("broken_records", `${broken} employee record${broken === 1 ? " is" : "s are"} broken and won't sync`);
  }
  return { ok: true };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
