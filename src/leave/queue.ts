/**
 * The leave queue, its dead-letter queue, and the hourly run that fills it.
 * Nothing here runs while leave is off, and nothing here may throw into
 * onboarding (ADR-0017).
 */
import { ConnecteamClient } from "../connecteam/client.js";
import { SyncStore } from "../db/store.js";
import { logEvent } from "../log.js";
import { LeaveTypesError, readLeaveMapping } from "./config.js";
import { LeaveConnecteamClient, type ApprovedRequest } from "./connecteam.js";
import { LeaveEhClient } from "./eh.js";
import { DEAD_LETTER_ALERT, LEAVE_TYPES_ALERT, notInEhAlert } from "./messages.js";
import { PEOPLE_PER_JOB } from "./people.js";
import { refreshGroup, type RefreshOutcome } from "./refresh.js";
import { LEAVE_DLQ_NAME, LEAVE_QUEUE_NAME, leaveMode, type LeaveMode } from "./settings.js";
import { LeaveStore } from "./store.js";

/** Refresh these people's balances. IDs only: everything else is read when the job runs. */
export interface LeaveJob {
  ctUserIds: number[];
}

/** The Worker settings leave uses. The real Env satisfies this. */
export interface LeaveEnv {
  DB: D1Database;
  LEAVE_QUEUE?: Queue<LeaveJob>;
  LEAVE_SYNC?: string;
  EH_WEBHOOK_SECRET?: string;
  CT_API_KEY: string;
  EH_API_KEY: string;
  EH_BUSINESS_ID: string;
  CT_CUSTOM_PUBLISHER_ID: string;
  ADMIN_CONNECTEAM_CHANNEL_ID: string;
}

const HOUR_MS = 60 * 60 * 1000;
/** The most messages one `sendBatch` takes. */
const SEND_BATCH = 100;
/** No call starts after this long: under Cloudflare's 15 minutes, so the job can still finish properly. */
const JOB_MS = 10 * 60 * 1000;
const FIRST_RETRY_S = 30;
const DEAD_LETTER_ALERT_MS = 24 * HOUR_MS;
/** People named in one alert, so it fits a Connecteam message. */
const NAMED = 4;

export function isLeaveQueue(queue: string): boolean {
  return queue === LEAVE_QUEUE_NAME || queue === LEAVE_DLQ_NAME;
}

/** `test` is only for tests. */
export async function handleLeaveBatch(batch: MessageBatch<LeaveJob>, env: LeaveEnv, test: { paceMs?: number } = {}): Promise<void> {
  const mode = leaveMode(env.LEAVE_SYNC);
  if (mode === "off") {
    // Cloudflare can keep a queue connected after a deploy that no longer names it.
    for (const message of batch.messages) message.ack();
    logEvent({ evt: "leave_off", discarded: batch.messages.length });
    return;
  }
  if (batch.queue === LEAVE_DLQ_NAME) return handleDeadLetters(batch, env);

  for (const message of batch.messages) {
    let status: RefreshOutcome["status"] = "retry";
    try {
      status = await runJob(message.body, env, mode, test);
    } catch (error) {
      logEvent({ evt: "leave_refresh", status: "retry", reason: text(error) });
    }
    if (status === "retry") message.retry({ delaySeconds: FIRST_RETRY_S * 2 ** (message.attempts - 1) });
    else message.ack();
  }
}

async function runJob(job: LeaveJob, env: LeaveEnv, mode: Exclude<LeaveMode, "off">, test: { paceMs?: number }): Promise<RefreshOutcome["status"]> {
  const store = new LeaveStore(env.DB);
  const types = await readLeaveMapping(env.DB);
  const people = await store.getPeople(job.ctUserIds);
  if (people.length === 0) return "done";

  const now = Date.now();
  const giveUpAt = now + JOB_MS;
  const deps = {
    ct: new LeaveConnecteamClient({ apiKey: env.CT_API_KEY, giveUpAt }),
    eh: new LeaveEhClient({ apiKey: env.EH_API_KEY, businessId: env.EH_BUSINESS_ID, giveUpAt, ...test }),
    types,
    now,
  };
  const { status, reason, records, counts, notInEh } = await refreshGroup(people, deps, mode);
  await store.recordResults(records, now);
  if (status === "paused") await new SyncStore(env.DB).setMarker("leave_paused_at", now);
  const results: Record<string, number> = {};
  for (const { result } of records) results[result] = (results[result] ?? 0) + 1;
  logEvent({
    evt: "leave_refresh",
    mode,
    status,
    ...(reason === undefined ? {} : { reason }),
    people: results,
    ...counts,
    notInEh: notInEh.length,
  });
  // Only once leave is on: the message says the hours were taken off, and in preview they weren't.
  if (mode === "on") await alertNotInEh(notInEh, env, store, now, deps.ct);
  return status;
}

/** Tells the admin channel about time off approved in Connecteam that EH doesn't have, once for each request. */
async function alertNotInEh(requests: readonly ApprovedRequest[], env: LeaveEnv, store: LeaveStore, now: number, limits: LeaveConnecteamClient): Promise<void> {
  const claimed: string[] = [];
  await sendOrRelease(env, store, claimed, async (ct) => {
    const fresh: ApprovedRequest[] = [];
    for (const request of requests) {
      const key = `request:${request.id}`;
      if (!(await store.claimAlert(key, null, now))) continue;
      claimed.push(key);
      fresh.push(request);
    }
    if (fresh.length === 0) return null;
    // Onboarding's client doesn't give way. The alert can wait for a later run.
    if ((await limits.giveWay()).outcome !== "ok") throw new Error("too few Connecteam calls left");
    const named = [];
    for (const request of fresh.slice(0, NAMED)) {
      const user = await ct.getUser(request.userId);
      const found = user.outcome === "ok" ? user.data : null;
      named.push({ request, person: { ctUserId: request.userId, ...(found ? { firstName: found.firstName, lastName: found.lastName } : {}) } });
    }
    return notInEhAlert(named, fresh.length - named.length);
  });
}

/** Jobs that used up their retries. One alert a day covers them all: the usual causes stop everyone at once. */
async function handleDeadLetters(batch: MessageBatch<LeaveJob>, env: LeaveEnv): Promise<void> {
  try {
    await new SyncStore(env.DB).bumpCounter("leave_dl_total", batch.messages.length);
    logEvent({ evt: "leave_dead_letter", jobs: batch.messages.length });
    const store = new LeaveStore(env.DB);
    if (await store.claimAlert("dead_letter", DEAD_LETTER_ALERT_MS, Date.now())) {
      await sendOrRelease(env, store, ["dead_letter"], async () => ((await mappingIsBroken(env)) ? LEAVE_TYPES_ALERT : DEAD_LETTER_ALERT));
    }
  } catch (error) {
    // The next hourly run covers these people anyway, so a failed alert mustn't loop this queue.
    logEvent({ evt: "leave_dead_letter", reason: text(error) });
  } finally {
    for (const message of batch.messages) message.ack();
  }
}

async function mappingIsBroken(env: LeaveEnv): Promise<boolean> {
  try {
    await readLeaveMapping(env.DB);
    return false;
  } catch (error) {
    return error instanceof LeaveTypesError;
  }
}

/**
 * Posts what `write` returns (null: nothing to say). If that fails in any way,
 * gives the claims back, so the next run sends it. Never throws for a failed
 * send: the balances are already set, and trying the job again wouldn't help.
 */
async function sendOrRelease(env: LeaveEnv, store: LeaveStore, claimed: string[], write: (ct: ConnecteamClient) => Promise<string | null>): Promise<void> {
  const ct = new ConnecteamClient({ apiKey: env.CT_API_KEY, customPublisherId: Number(env.CT_CUSTOM_PUBLISHER_ID) });
  let reason: string;
  try {
    const message = await write(ct);
    if (message === null) return;
    const sent = await ct.sendChannelMessage(env.ADMIN_CONNECTEAM_CHANNEL_ID, message);
    if (sent.outcome === "ok") return;
    reason = `Connecteam answered ${sent.status}`;
  } catch (error) {
    reason = text(error);
  }
  logEvent({ evt: "leave_alert_failed", reason });
  for (const key of claimed) await store.releaseAlert(key);
}

/** Once an hour, queue a refresh of everyone. Called at the end of the cron, and never throws into it. */
export async function runLeaveCron(env: LeaveEnv): Promise<void> {
  if (leaveMode(env.LEAVE_SYNC) === "off") return;
  try {
    const meta = new SyncStore(env.DB);
    const last = (await meta.readMeta(["leave_hourly_at"])).leave_hourly_at ?? 0;
    const now = Date.now();
    if (now - last < HOUR_MS) return;

    const ids = (await new LeaveStore(env.DB).listPeople()).map((person) => person.ctUserId);
    await queueRefresh(env, ids);
    // After the send, so a failed one is tried again next minute. Jobs sent twice do no harm.
    await meta.setMarker("leave_hourly_at", now);
    logEvent({ evt: "leave_hourly", people: ids.length });
  } catch (error) {
    logEvent({ evt: "leave_hourly", error: text(error) });
  }
}

/** Queues a refresh of these people, in groups. Throws if they couldn't all be queued. */
export async function queueRefresh(env: LeaveEnv, ctUserIds: readonly number[]): Promise<void> {
  // Only bound when the deploy was built with leave not off.
  if (!env.LEAVE_QUEUE) throw new Error("the leave queue isn't bound: deploy with npm run deploy");
  const jobs = chunk(ctUserIds, PEOPLE_PER_JOB).map((group) => ({ body: { ctUserIds: group } }));
  for (const some of chunk(jobs, SEND_BATCH)) await env.LEAVE_QUEUE.sendBatch(some);
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
