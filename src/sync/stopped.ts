/**
 * What happens while this client's field map can't be used (ADR-0019): nothing
 * goes to Employment Hero, queued jobs wait, and the admin channel is told.
 */
import type { ConnecteamClient } from "../connecteam/client.js";
import type { SyncGateway } from "./gateway.js";
import { fieldMapStoppedMessage } from "./messages.js";
import { NO_EMPLOYEE, releaseNotice, sendClaimed, shouldPostNotice } from "./notices.js";

const ALERTED = "notice:field_map_stopped";
const REPEAT_MS = 24 * 60 * 60 * 1000;

/** Posts the alert, once a day at most. The cron alone calls this, so two runs can't both post it. */
export async function alertStopped(
  deps: { store: Pick<SyncGateway, "readMeta" | "setMarker">; ct: Pick<ConnecteamClient, "sendChannelMessage">; adminChannelId: string },
  reason: string,
  now: number,
): Promise<void> {
  if (!(await shouldPostNotice(deps.store, ALERTED, REPEAT_MS, now))) return;
  await sendClaimed(deps.store, ALERTED, NO_EMPLOYEE, "field_map_stopped", () =>
    deps.ct.sendChannelMessage(deps.adminChannelId, fieldMapStoppedMessage(reason)),
  );
}

/** The field map works: the next time it breaks is news again. */
export async function clearStopped(store: Pick<SyncGateway, "readMeta" | "setMarker">): Promise<void> {
  if (((await store.readMeta([ALERTED]))[ALERTED] ?? 0) > 0) await releaseNotice(store, ALERTED);
}

/** Minutes, by delivery number: quick at first, then over 17 hours in all, as a person has to fix it. Cloudflare allows 12 hours at most. */
const HOLD_MINUTES = [5, 15, 60, 240, 720];

export function holdDelaySeconds(attempts: number): number {
  return 60 * (HOLD_MINUTES[Math.max(0, attempts - 1)] ?? HOLD_MINUTES.at(-1)!);
}
