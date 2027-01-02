/** The `leave` part of `GET /health`: counts and times only. It never decides whether the sync is healthy. */
import { readLeaveMapping } from "./config.js";
import { leaveMode, type LeaveMode } from "./settings.js";

export interface LeaveHealth {
  mode: Exclude<LeaveMode, "off">;
  /** "ok", or why the Leave type mapping can't be used. */
  leaveTypes: string;
  /** ISO times, or null when it hasn't happened. */
  lastHourlyRunAt: string | null;
  /** The last refresh that worked. */
  lastRefreshAt: string | null;
  /** When leave last stopped for the day to leave Connecteam calls for onboarding. */
  pausedAt: string | null;
  /** Leave jobs that used up their retries. */
  deadLettered: number;
  /** How many people's last refresh went each way. */
  people: Record<string, number>;
}

interface Db {
  prepare(query: string): { all(): Promise<{ results: unknown[] }> };
}

/** Null while leave is off, or when its tables can't be read. */
export async function buildLeaveHealth(env: { DB: Db; LEAVE_SYNC?: string }): Promise<LeaveHealth | null> {
  const mode = leaveMode(env.LEAVE_SYNC);
  if (mode === "off") return null;
  let leaveTypes = "ok";
  try {
    await readLeaveMapping(env.DB);
  } catch (error) {
    leaveTypes = error instanceof Error ? error.message : "can't be used";
  }
  try {
    const read = async <T>(sql: string) => (await env.DB.prepare(sql).all()).results as T[];
    const meta = new Map(
      (await read<{ key: string; num: number }>("SELECT key, num FROM sync_meta WHERE key LIKE 'leave_%'")).map((r) => [r.key, r.num]),
    );
    const results = await read<{ result: string; n: number; at: number | null }>(
      "SELECT result, COUNT(*) AS n, MAX(CASE result WHEN 'failed' THEN NULL ELSE refreshed_at END) AS at FROM leave_person GROUP BY result",
    );
    return {
      mode,
      leaveTypes,
      lastHourlyRunAt: iso(meta.get("leave_hourly_at")),
      lastRefreshAt: iso(Math.max(0, ...results.map((r) => r.at ?? 0))),
      pausedAt: iso(meta.get("leave_paused_at")),
      deadLettered: meta.get("leave_dl_total") ?? 0,
      people: Object.fromEntries(results.map((r) => [r.result, r.n])),
    };
  } catch {
    return null;
  }
}

function iso(at: number | undefined): string | null {
  return at ? new Date(at).toISOString() : null;
}
