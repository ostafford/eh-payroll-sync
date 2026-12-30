/**
 * The "trial finished" message -> the admin channel (#258, ADR-0018): run from
 * the cron each tick, it posts once every trial pair has linked or couldn't.
 *
 * Claimed for good by when the trial started, before it's sent, so no tick
 * repeats it (ADR-0007). A failed send releases the claim, and the next tick
 * sends it.
 */
import type { ConnecteamClient } from "../connecteam/client.js";
import { logEvent } from "../log.js";
import type { SyncGateway } from "./gateway.js";
import { LINKING_RELEASED_AT, LINKING_STARTED_AT, linkingState, trialProgress, type LinkList } from "./linking.js";
import { trialFinishedMessage } from "./messages.js";
import { NO_EMPLOYEE, noticeKey, sendClaimed, shouldPostNotice } from "./notices.js";

export interface TrialNoticeDeps {
  ct: Pick<ConnecteamClient, "sendChannelMessage">;
  store: Pick<SyncGateway, "readMeta" | "setMarker"> & { readLinkList(): Promise<LinkList> };
  adminChannelId: string;
  now?: () => number;
}

export async function postTrialFinished(deps: TrialNoticeDeps): Promise<"none" | "sent" | "failed"> {
  // The state alone first: outside a trial, a tick costs one small read.
  const meta = await deps.store.readMeta([LINKING_STARTED_AT, LINKING_RELEASED_AT]);
  if (linkingState(meta) !== "trial") return "none";
  const { linked, blocked, waiting } = trialProgress(await deps.store.readLinkList());
  if (waiting > 0 || linked + blocked === 0) return "none";

  const key = await noticeKey("trial_finished", NO_EMPLOYEE, [String(meta[LINKING_STARTED_AT])]);
  if (!(await shouldPostNotice(deps.store, key, "forever", (deps.now ?? Date.now)()))) return "none";
  const sent = await sendClaimed(deps.store, key, NO_EMPLOYEE, "trial_finished", () =>
    deps.ct.sendChannelMessage(deps.adminChannelId, trialFinishedMessage(linked, blocked)),
  );
  const result = sent ? "sent" : "failed";
  logEvent({ evt: "trial_finished", result, linked, blocked });
  return result;
}
