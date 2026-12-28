/**
 * What to say, and when. One message when a problem starts, one if it turns
 * into a different problem, a reminder once a day while it lasts, and one when
 * it's over. The very first run always says something, which proves that the
 * webhook works.
 *
 * The state is saved only after its message was accepted. If the message can't
 * be sent, the run throws and the next one tries again.
 */
import { checkHealth, type CheckResult, type Fetch, type Problem } from "./check.js";

export const RETRY_AFTER_MS = 20_000;
export const REMIND_AFTER_MS = 24 * 60 * 60 * 1000;

export type State = { ok: true } | { ok: false; problem: Problem; since: number; saidAt: number };

export interface Store {
  /** null when nothing was ever saved. */
  load(): Promise<State | null>;
  save(state: State): Promise<void>;
}

export interface WatchDeps {
  healthUrl: string;
  fetch: Fetch;
  store: Store;
  /** Resolves only once the message was accepted. */
  say: (text: string) => Promise<void>;
  now: () => Date;
  wait: (ms: number) => Promise<void>;
}

export async function watch(deps: WatchDeps): Promise<CheckResult> {
  let result = await checkHealth(deps.healthUrl, deps.fetch, deps.now());
  if (!result.ok) {
    // One dropped request isn't an outage, so look twice before saying anything.
    await deps.wait(RETRY_AFTER_MS);
    result = await checkHealth(deps.healthUrl, deps.fetch, deps.now());
  }

  const at = deps.now().getTime();
  let last: State | null;
  try {
    last = await deps.store.load();
  } catch {
    // Not knowing what was said is no reason to stay quiet about a problem.
    if (!result.ok) await deps.say(problemText(result.reason));
    throw new Error("couldn't read the saved state");
  }

  const next = decide(last, result, at);
  if (next) {
    await deps.say(next.text);
    await deps.store.save(next.state);
  }
  return result;
}

/** The message to send and the state to save with it, or null to stay quiet. */
export function decide(last: State | null, result: CheckResult, at: number): { text: string; state: State } | null {
  if (result.ok) {
    if (last === null) return { text: "eh-payroll-sync health watch is on. First check: healthy.", state: { ok: true } };
    if (last.ok) return null;
    return { text: `eh-payroll-sync is healthy again, after about ${duration(at - last.since)}.`, state: { ok: true } };
  }

  const { problem, reason } = result;
  if (last === null || last.ok) {
    return { text: problemText(reason), state: { ok: false, problem, since: at, saidAt: at } };
  }
  const changed = last.problem !== problem;
  if (!changed && at - last.saidAt < REMIND_AFTER_MS) return null;
  const text = changed ? problemText(reason) : `Still failing after ${duration(at - last.since)}. ${problemText(reason)}`;
  return { text, state: { ok: false, problem, since: last.since, saidAt: at } };
}

const problemText = (reason: string): string =>
  `eh-payroll-sync needs a look: ${reason}. What to do: docs/RUNBOOK.md, "External health watch".`;

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hours` : `${Math.round(hours / 24)} days`;
}
