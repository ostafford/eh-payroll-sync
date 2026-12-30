/**
 * Keeping a Linked employee's address safe while a new one is written
 * (ADR-0009). Given a suburb EH doesn't recognise, EH answers 200 but blanks
 * the suburb, state, postcode and country it held. The old address is read
 * before the write and put back after it, from memory only: it's never
 * stored, logged or put in a message (ADR-0001).
 */
import type { EhPayrollClient, EhResult } from "../eh/client.js";
import type { EhEmployee, EhEmployeePayload } from "../eh/types.js";
import type { SyncGateway } from "./gateway.js";

/** The fields that say where an address is: EH blanks them together, with the country. */
const LOCALITY = ["residentialSuburb", "residentialState", "residentialPostCode"] as const;

/** Every field of an address that's put back. */
const ADDRESS = ["residentialStreetAddress", "residentialAddressLine2", ...LOCALITY, "residentialCountry"] as const;

const isBlank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";

/** The address in an EH record, to put back if a write blanks it. Null when there's none to lose. */
export function heldAddress(record: EhEmployee | null): EhEmployeePayload | null {
  if (!record || hasNoAddress(record)) return null;
  const held: EhEmployeePayload = {};
  for (const f of ADDRESS) if (!isBlank(record[f])) held[f] = String(record[f]);
  // Only when set: every other address is taken as Australian.
  if (record.residentialAddressIsOverseas === true) held.residentialAddressIsOverseas = true;
  return held;
}

/**
 * Whether EH blanked an address: `now` has no suburb, and lacks part of what
 * it was given (`expected`: the address sent, the one it held, or both).
 */
export function isAddressBlanked(expected: Record<string, unknown>, now: Record<string, unknown>): boolean {
  return isBlank(now.residentialSuburb) && LOCALITY.some((f) => !isBlank(expected[f]) && isBlank(now[f]));
}

/** Whether an EH record holds no address, as one that was blanked and never put back. */
export function hasNoAddress(record: EhEmployee): boolean {
  return LOCALITY.every((f) => isBlank(record[f]));
}

/** An EH call whose throw (a response cut off partway) counts as a failed one: the old address is in memory, so the job must go on. */
export async function throwAsRetryable<T>(call: () => Promise<EhResult<T>>): Promise<EhResult<T>> {
  try {
    return await call();
  } catch {
    return { outcome: "retryable", status: null, detail: "the call to Employment Hero failed" };
  }
}

/** The waits before each try at putting an address back, in ms: about 15 s in all, as only this job can. */
const RESTORE_WAITS_MS = [0, 1_000, 4_000, 10_000];

/**
 * Put `old` back. True once EH is seen to hold an address again: a 200 alone
 * doesn't say so. False when EH stays down, or won't take `old` either.
 */
export async function restoreAddress(
  eh: Pick<EhPayrollClient, "upsertByExternalId" | "getByExternalId">,
  matchKey: string,
  old: EhEmployeePayload,
  ehRecord: EhEmployee,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  for (const wait of RESTORE_WAITS_MS) {
    if (wait > 0) await sleep(wait);
    const put = await throwAsRetryable(() => eh.upsertByExternalId(matchKey, old, ehRecord));
    if (put.outcome === "validation") return false;
    if (put.outcome !== "ok") continue;
    const read = await throwAsRetryable(() => eh.getByExternalId(matchKey));
    if (read.outcome === "ok" && read.data && !isAddressBlanked(old, read.data)) return true;
  }
  return false;
}

type MarkerStore = Pick<SyncGateway, "setMarker">;

/**
 * The `sync_meta` marker set while a write could leave an address blank in EH
 * (ADR-0007): when it began, never the address. Still set at a later job, the
 * one that set it died, and the old address with it.
 */
const markerKey = (ctUserId: number) => `address_write:${ctUserId}`;

/** How long a set marker may belong to a job still running, which is about to put the address back. */
const ADDRESS_WRITE_LEASE_MS = 60_000;

export async function readAddressMarker(store: Pick<SyncGateway, "readMeta">, ctUserId: number): Promise<number> {
  return (await store.readMeta([markerKey(ctUserId)]))[markerKey(ctUserId)] ?? 0;
}

export function isAddressWriteRunning(marker: number, now: number): boolean {
  return now - marker < ADDRESS_WRITE_LEASE_MS;
}

/**
 * Set the marker, before the old address is read: one read while another job
 * has it blank couldn't be put back. False when another job holds it.
 */
export function beginAddressWrite(store: Pick<SyncGateway, "claimMarker">, ctUserId: number, now: number): Promise<boolean> {
  return store.claimMarker(markerKey(ctUserId), now);
}

/** EH holds what it did or the new address, or the admin has been told: nothing left to check. */
export async function endAddressWrite(store: MarkerStore, ctUserId: number): Promise<void> {
  await store.setMarker(markerKey(ctUserId), 0);
}

/** This job is done but can't say EH holds an address: the marker stays, dated so the next job checks at once. */
export async function leaveAddressUnsettled(store: MarkerStore, ctUserId: number, now: number): Promise<void> {
  await store.setMarker(markerKey(ctUserId), now - ADDRESS_WRITE_LEASE_MS);
}
