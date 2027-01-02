/** Someone the admin unlinked, or chose not to include (#312, ADR-0021): what a sync job does for them. */
import { describe, expect, it } from "vitest";
import { handleDeadLetter, runSyncJob } from "../src/sync/consumer.js";
import { takeBaseline } from "../src/sync/baseline.js";
import { applyFieldMap } from "../src/mapping/apply.js";
import type { SyncJob } from "../src/sync/job.js";
import { cloneUser, deps, fakeCt, fakeEh, fakeGateway, fieldMap } from "./support/sync-fakes.js";

const ID = 9170357;
const edit = (at: number): SyncJob => ({ reason: "profile_update", ctUserId: ID, eventTimestamp: at });
const approval = (at: number): SyncJob => ({ ...edit(at), reason: "approval" });

/** As `unlinkSql` leaves them: Held, with nothing stored about EH but who they were unlinked from. */
function unlinkedStore() {
  const store = fakeGateway({ ctUserId: ID, lastOutcome: "existing_match" });
  store.unlinked.set(ID, { ehEmployeeId: "987", at: 40 });
  store.undecided.add(ID);
  return store;
}

const quiet = (ct: ReturnType<typeof fakeCt>, eh: ReturnType<typeof fakeEh>) => {
  expect(eh.upserts).toEqual([]);
  expect(eh.gets).toBe(0);
  expect(ct.dms).toEqual([]);
  expect(ct.channels).toEqual([]);
};

describe("an unlinked person", () => {
  it("has their edits and approvals do nothing until the admin decides, though EH still holds their Payroll ID", async () => {
    for (const job of [edit(100), approval(100)]) {
      const store = unlinkedStore();
      const [ct, eh] = [fakeCt(cloneUser()), fakeEh()];
      expect(await runSyncJob(job, deps({ store, ct, eh }))).toMatchObject({ status: "skipped" });
      quiet(ct, eh);
      expect(store.rows.get(ID)?.lastSyncedTs).toBeNull();
    }
  });

  it("links again once the admin confirms a pair, and nothing holds them from then on", async () => {
    const store = unlinkedStore();
    store.pending.set(ID, { ctUserId: ID, ehEmployeeId: "987", confirmedAt: 50 });
    const [ct, eh] = [fakeCt(cloneUser()), fakeEh()];
    expect(await runSyncJob({ ...edit(100), reason: "link" }, deps({ store, ct, eh }))).toMatchObject({ status: "synced" });
    expect(eh.upserts).toEqual([]);
    expect(store.rows.get(ID)?.linkedAt).not.toBeNull();
    expect(store.unlinked.has(ID)).toBe(false);
  });

  it("marked a new hire is held, not written over the old record, while that record has their Payroll ID", async () => {
    const store = unlinkedStore();
    store.pending.set(ID, { ctUserId: ID, ehEmployeeId: null, confirmedAt: 50 });
    const [ct, eh] = [fakeCt(cloneUser()), fakeEh()];
    expect(await runSyncJob(approval(100), deps({ store, ct, eh }))).toMatchObject({ status: "held" });
    expect(eh.upserts).toEqual([]);
    expect(ct.dms).toEqual([]);
    const told = ct.channels.map((c) => c.text).join("\n");
    expect(told).toContain("unlinked from EH employee 987");
    expect(told).toContain("still has their External ID");
    expect(store.unlinked.has(ID)).toBe(true);
  });

  it("marked a new hire is created once the old record no longer has their Payroll ID", async () => {
    const store = unlinkedStore();
    store.pending.set(ID, { ctUserId: ID, ehEmployeeId: null, confirmedAt: 50 });
    const eh = fakeEh({ id: 555 });
    const record = eh.getByExternalId.bind(eh);
    eh.getByExternalId = async (key) => (eh.upserts.length === 0 ? { outcome: "ok", data: null } : record(key));
    expect(await runSyncJob(approval(100), deps({ store, eh }))).toMatchObject({ status: "synced", ehEmployeeId: "555" });
    expect(eh.upserts).toHaveLength(1);
    expect(store.unlinked.has(ID)).toBe(false);
    expect(store.rows.get(ID)?.ehEmployeeId).toBe("555");
  });
});

describe("someone not included", () => {
  /** Linked, with a changed job title the next sync would send. */
  async function linkedWithAChange() {
    const mapped = applyFieldMap(cloneUser(), fieldMap);
    const baseline = await takeBaseline({ ...mapped.payload, jobTitle: "Before" }, fieldMap, "test-baseline-key", [], mapped.smsfAbn);
    return fakeGateway({ ctUserId: ID, ehEmployeeId: "987", externalId: String(ID), lastOutcome: "ok", linkedAt: 1, baseline });
  }

  it("is never created, updated or messaged, whatever they were before and whatever queued the job", async () => {
    const confirmed = fakeGateway();
    confirmed.pending.set(ID, { ctUserId: ID, ehEmployeeId: "987", confirmedAt: 50 });
    const newHire = fakeGateway();
    newHire.pending.set(ID, { ctUserId: ID, ehEmployeeId: null, confirmedAt: 50 });
    for (const store of [fakeGateway(), confirmed, newHire, await linkedWithAChange()]) {
      store.notIncluded.add(ID);
      for (const job of [edit(100), approval(101)]) {
        const [ct, eh] = [fakeCt(cloneUser()), fakeEh()];
        expect(await runSyncJob(job, deps({ store, ct, eh }))).toMatchObject({ status: "skipped", reason: expect.stringContaining("not included") });
        quiet(ct, eh);
      }
      const ct = fakeCt(cloneUser());
      await handleDeadLetter(edit(102), deps({ store, ct }));
      expect(ct.channels).toEqual([]);
    }
  });

  it("still has the admin told of an address that may be blank in EH, even when their job has used up its retries", async () => {
    const store = await linkedWithAChange();
    store.notIncluded.add(ID);
    store.meta.set(`address_write:${ID}`, 5);
    const ct = fakeCt(cloneUser());
    await handleDeadLetter(edit(100), deps({ store, ct }));
    expect(ct.channels.map((c) => c.text)).toEqual([expect.stringContaining("may no longer hold a full residential address")]);
  });

  it("once included again, has what they changed meanwhile sent", async () => {
    const store = await linkedWithAChange();
    store.notIncluded.add(ID);
    await runSyncJob(edit(100), deps({ store }));
    store.notIncluded.delete(ID);
    const eh = fakeEh();
    expect(await runSyncJob(edit(200), deps({ store, eh }))).toMatchObject({ status: "synced" });
    expect(Object.keys(eh.upserts[0]!.payload)).toEqual(["jobTitle"]);
  });
});

describe("a Linked employee's part-filled address (#312)", () => {
  it("is noted as waiting until it's filled in, and then sent", async () => {
    const mapped = applyFieldMap(cloneUser(), fieldMap);
    const taken = await takeBaseline(mapped.payload, fieldMap, "test-baseline-key", [], mapped.smsfAbn);
    // No address in Connecteam when they were linked, so a blank suburb now is part-filled, not cleared.
    const baseline = { ...taken, units: { ...taken.units, residentialAddress: "none" }, filled: { ...taken.filled, residentialAddress: [] } };
    const store = fakeGateway({ ctUserId: ID, ehEmployeeId: "987", externalId: String(ID), lastOutcome: "ok", linkedAt: 1, baseline });
    const partly = cloneUser();
    partly.customFields.find((f) => f.value === mapped.payload.residentialSuburb)!.value = "";
    const key = `part_filled:${ID}`;
    await runSyncJob(edit(100), deps({ store, ct: fakeCt(partly), now: () => 5_000 }));
    expect(store.meta.get(key)).toBe(5_000);
    const eh = fakeEh({ current: { residentialSuburb: "Elsewhere" } });
    await runSyncJob(edit(200), deps({ store, eh, now: () => 9_000 }));
    expect(eh.upserts.some((u) => "residentialSuburb" in u.payload)).toBe(true);
    expect(store.meta.get(key)).toBe(0);
  });
});
