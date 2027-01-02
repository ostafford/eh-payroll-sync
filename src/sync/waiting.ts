/**
 * A Linked employee's bank account or address that stays part-filled (#312).
 * The sync holds it until it's whole (ADR-0009), so the admin is told once it
 * has waited a day: payroll still has the old one.
 */
import type { ConnecteamClient } from "../connecteam/client.js";
import { logEvent } from "../log.js";
import type { SyncGateway } from "./gateway.js";
import { partFilledMessage } from "./messages.js";
import { noticeKey, sendClaimed, shouldPostNotice } from "./notices.js";

/** Connecteam sends an edit per field saved, so most are whole again within minutes. */
export const PART_FILLED_WAIT_MS = 24 * 60 * 60 * 1000;

/** `sync_meta` key prefix, then the Connecteam user id: when the wait began, negative once the admin was told, 0 once it's over. */
export const PART_FILLED_PREFIX = "part_filled:";

/** Note that details are waiting, or no longer are. A wait already noted keeps its start. */
export async function notePartFilled(
  store: Pick<SyncGateway, "readMeta" | "setMarker">,
  ctUserId: number,
  waiting: boolean,
  now: number,
): Promise<void> {
  const key = `${PART_FILLED_PREFIX}${ctUserId}`;
  const since = (await store.readMeta([key]))[key] ?? 0;
  if (waiting !== (since !== 0)) await store.setMarker(key, waiting ? now : 0);
}

export interface PartFilled {
  ctUserId: number;
  since: number;
}

export interface PartFilledDeps {
  ct: Pick<ConnecteamClient, "getUser" | "sendChannelMessage">;
  store: Pick<SyncGateway, "readMeta" | "setMarker"> & {
    /** Who has waited since `before` or earlier and hasn't been told of, less anyone archived, unlinked or not included. */
    listPartFilled(before: number): Promise<PartFilled[]>;
    /** This wait was told of: {@link listPartFilled} leaves it out from now on. */
    markPartFilledTold(waiting: PartFilled): Promise<void>;
  };
  adminChannelId: string;
  now?: () => number;
}

/** Run from the cron each tick. One message per wait: claimed before it's sent (ADR-0007), and a failed send goes again next tick. */
export async function postPartFilled(deps: PartFilledDeps): Promise<void> {
  const now = (deps.now ?? Date.now)();
  for (const waiting of await deps.store.listPartFilled(now - PART_FILLED_WAIT_MS)) {
    const { ctUserId, since } = waiting;
    const user = await deps.ct.getUser(ctUserId);
    if (user.outcome === "retryable") return; // Connecteam is down: the next tick tries again.
    if (user.outcome === "error") continue;
    if (user.data) {
      const person = { ctUserId, firstName: user.data.firstName, lastName: user.data.lastName };
      const key = await noticeKey("part_filled", ctUserId, [String(since)]);
      if (await shouldPostNotice(deps.store, key, "forever", now)) {
        const sent = await sendClaimed(deps.store, key, ctUserId, "part_filled", () =>
          deps.ct.sendChannelMessage(deps.adminChannelId, partFilledMessage(person)),
        );
        if (!sent) return;
        logEvent({ evt: "part_filled_told", ctUserId });
      }
    }
    await deps.store.markPartFilledTold(waiting);
  }
}
