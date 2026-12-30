/**
 * When a confirmed pair links (#258, ADR-0018), job by job: whose turn it is,
 * the approval gate, and what a retry does. What a link itself does is in
 * sync-consumer.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import { applyFieldMap, type ConnecteamUser } from "../src/mapping/apply.js";
import { handleDeadLetter, runSyncJob, type SyncDeps } from "../src/sync/consumer.js";
import { payloadHash } from "../src/sync/canonical.js";
import { baselineAtConfirm, takeBaseline } from "../src/sync/baseline.js";
import type { EmployeeLink } from "../src/sync/gateway.js";
import type { SyncJob } from "../src/sync/job.js";
import { baselineBeforeRulesKnown, cloneUser, deps, fakeCt, fakeEh, fakeGateway, fieldMap, userWithoutSuper, type CtFake } from "./support/sync-fakes.js";

const ME = 17760356;
const TARGET = "40213";
const KEY = "test-baseline-key";
const JOB_TITLE = 25145108;

const job = (reason: SyncJob["reason"], eventTimestamp = 2000): SyncJob => ({ reason, ctUserId: ME, eventTimestamp });

const edited = (customFieldId: number, value: unknown, user = cloneUser()): ConnecteamUser => {
  user.customFields.find((f) => f.customFieldId === customFieldId)!.value = value;
  return user;
};

type Store = ReturnType<typeof fakeGateway>;

/** A pair confirmed while the pack was `atConfirm`, for someone never approved unless told otherwise. */
async function confirmed(opts: { atConfirm?: ConnecteamUser; approved?: boolean; row?: Partial<EmployeeLink>; old?: boolean } = {}): Promise<Store> {
  const store = fakeGateway(opts.row ? { ctUserId: ME, ...opts.row } : {}, opts.approved ?? false);
  const mapped = applyFieldMap(opts.atConfirm ?? cloneUser(), fieldMap);
  const baseline = await baselineAtConfirm(mapped.payload, fieldMap, KEY, { unmapped: mapped.issues.map((i) => i.ehField) });
  store.pending.set(ME, { ctUserId: ME, ehEmployeeId: TARGET, confirmedAt: 1, baseline: opts.old ? baselineBeforeRulesKnown(baseline) : baseline });
  return store;
}

/** The hand-entered EH employee: found by Payroll ID only once it's been set. `calls` is every EH call made. */
function handEntered(stub: Parameters<typeof fakeEh>[0] = {}) {
  const eh = fakeEh({ id: Number(TARGET), ...stub });
  const lookUp = eh.getByExternalId.bind(eh);
  const calls: string[] = [];
  const state = { payrollId: null as string | null };
  const all = Object.assign(eh, {
    async getEmployee(id: string) {
      return { outcome: "ok", data: id === TARGET ? { id: Number(TARGET), externalId: state.payrollId, status: "Active" } : null };
    },
    async setExternalId(_id: string, key: string) {
      state.payrollId = key;
      return { outcome: "ok", data: null };
    },
    async getByExternalId(key: string) {
      return state.payrollId === key ? lookUp(key) : { outcome: "ok", data: null };
    },
  });
  return { state, calls, ...recorded(all, calls) };
}

/** `target`, noting the name of every method called on it. */
function recorded<T extends object>(target: T, calls: string[]): { api: T } {
  return {
    api: new Proxy(target, {
      get(t, name) {
        const v = Reflect.get(t, name) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          calls.push(String(name));
          return (v as (...a: unknown[]) => unknown).apply(t, args);
        };
      },
    }),
  };
}

const run = (j: SyncJob, store: Store, eh: ReturnType<typeof handEntered>, ct: CtFake) =>
  runSyncJob(j, deps({ store, eh: eh.api as unknown as SyncDeps["eh"], ct }));

/** Everything a job could leave behind in D1. */
const stored = (s: Store) => structuredClone({ rows: s.rows, log: s.log, meta: s.meta, pending: s.pending, rollups: s.rollups, counters: s.counters });

describe("a confirmed pair whose turn hasn't come (#258)", () => {
  const held: Partial<EmployeeLink> = { lastOutcome: "existing_match", lastSyncedTs: 1000 };
  const cases: Array<[string, SyncJob["reason"], Parameters<typeof confirmed>[0]]> = [
    ["their approval", "approval", { approved: true }],
    ["a profile edit before approval", "profile_update", {}],
    ["a profile edit after approval", "profile_update", { approved: true }],
    ["the recheck, for a Held person", "approval", { approved: true, row: held }],
    ["a sweep's job still queued from before", "link", {}],
    // Nothing was ever written to EH for them: a pay-run setting was wrong.
    ["a profile edit, after a follow-up that wrote nothing to EH", "profile_update", { approved: true, row: { lastOutcome: "follow_up", lastSyncedTs: 1000 } }],
  ];
  for (const state of ["not_started", "trial"] as const) {
    for (const [what, reason, opts] of cases) {
      it(`${state}: ${what} asks nobody, writes nothing, sends nothing and leaves nothing behind`, async () => {
        // An old Baseline and super filled in since: a link would ask EH about super first (#266).
        const store = await confirmed({ ...opts, atConfirm: userWithoutSuper(), old: true });
        store.linking.state = state;
        store.linking.trial.add(999);
        const eh = handEntered();
        const ct = fakeCt(edited(JOB_TITLE, "Team Lead"));
        const ctCalls: string[] = [];
        const before = stored(store);

        const out = await runSyncJob(job(reason), deps({ store, eh: eh.api as unknown as SyncDeps["eh"], ct: recorded(ct, ctCalls).api }));

        expect(out).toEqual({ status: "skipped", reason: "confirmed pair: its turn to link hasn't come" });
        expect(eh.calls).toEqual([]);
        expect(ctCalls).toEqual([]);
        expect(stored(store)).toEqual(before);
      });
    }
  }

  it("a job of theirs that ran out of retries posts no System alert and leaves nothing behind", async () => {
    const store = await confirmed({ approved: true });
    store.linking.state = "not_started";
    const ct = fakeCt(cloneUser());
    const before = stored(store);
    const onSystemAlert = vi.fn();
    await handleDeadLetter(job("approval"), { ...deps({ store, ct }), onSystemAlert });
    expect(ct.channels).toEqual([]);
    expect(onSystemAlert).not.toHaveBeenCalled();
    expect(stored(store)).toEqual(before);
  });

  it("links once its turn comes though their last sync, a Correction, had the same details", async () => {
    const store = await confirmed({ row: { lastOutcome: "correction", lastSyncedTs: 1000 } });
    const hash = await payloadHash(applyFieldMap(cloneUser(), fieldMap).payload);
    store.rows.set(ME, { ...store.rows.get(ME)!, lastPayloadHash: hash });
    const out = await run(job("link"), store, handEntered(), fakeCt(cloneUser()));
    expect(out.status).toBe("synced");
    expect(store.rows.get(ME)?.linkedAt).toBeTruthy();
  });

  it("not even someone left out of the sync by choice gets a row while they wait", async () => {
    const store = await confirmed({ approved: true });
    store.linking.state = "not_started";
    const map = { ...fieldMap, rules: { ...fieldMap.rules, exclude: [{ customFieldId: JOB_TITLE, name: "Job", values: ["Volunteer"] }] } };
    await runSyncJob(job("approval"), deps({ store, fieldMap: map, ct: fakeCt(edited(JOB_TITLE, "Volunteer")) }));
    expect(store.rows.size).toBe(0);
    expect(store.log).toEqual([]);
  });

  it("links after release, sending the edits made while waiting", async () => {
    const store = await confirmed();
    store.linking.state = "trial";
    const eh = handEntered();
    const ct = fakeCt(edited(JOB_TITLE, "Team Lead"));
    // The same edit, waiting then released: nothing the first job did stops the second.
    expect((await run(job("profile_update"), store, eh, ct)).status).toBe("skipped");
    expect((await run(job("approval"), store, eh, ct)).status).toBe("skipped");

    store.linking.state = "released";
    expect(await run(job("link", 3000), store, eh, ct)).toMatchObject({ status: "synced", ehEmployeeId: TARGET });

    expect(eh.state.payrollId).toBe(String(ME));
    expect(eh.api.upserts.map((u) => u.payload)).toEqual([{ jobTitle: "Team Lead" }]);
    expect(ct.channels.filter((c) => c.text.startsWith("🔗"))).toHaveLength(1);
    expect(store.rows.get(ME)?.linkedAt).toBe(1_000_000);
  });
});

describe("a confirmed pair whose turn it is (#258)", () => {
  for (const reason of ["link", "approval", "profile_update"] as const) {
    it(`links on a ${reason} job with no approval, in the trial or once released`, async () => {
      for (const state of ["trial", "released"] as const) {
        const store = await confirmed();
        store.linking.state = state;
        if (state === "trial") store.linking.trial.add(ME);
        const eh = handEntered();
        expect(await run(job(reason), store, eh, fakeCt(cloneUser()))).toMatchObject({ status: "synced", ehEmployeeId: TARGET });
        expect(store.rows.get(ME)?.linkedAt).toBe(1_000_000);
        expect(eh.calls).not.toContain("upsertByExternalId"); // only the Payroll ID is set
      }
    });
  }

  it("links a Held person on the sweep's job", async () => {
    const store = await confirmed({ row: { lastOutcome: "existing_match", lastSyncedTs: 1000 } });
    expect(await run(job("link"), store, handEntered(), fakeCt(cloneUser()))).toMatchObject({ status: "synced" });
    expect(store.rows.get(ME)?.linkedAt).toBe(1_000_000);
  });

  it("an unapproved blocked pair links on a profile edit once the cause is fixed in EH", async () => {
    const store = await confirmed();
    const eh = handEntered();
    eh.state.payrollId = "99999"; // EH holds someone else's number
    const ct = fakeCt(cloneUser());
    expect((await run(job("link"), store, eh, ct)).status).toBe("collision");
    expect(ct.channels).toHaveLength(1); // one Can't-link alert

    eh.state.payrollId = null; // cleared by hand
    expect((await run(job("profile_update", 3000), store, eh, ct)).status).toBe("synced");
    expect(store.rows.get(ME)?.linkedAt).toBe(1_000_000);
  });

  it("a redelivered link job sends nothing twice", async () => {
    const store = await confirmed();
    const eh = handEntered();
    const ct = fakeCt(edited(JOB_TITLE, "Team Lead"));
    // Each redelivery starts again from the top; the first finds them linked.
    for (let i = 0; i < 3; i++) await run(job("link"), store, eh, ct);
    expect(ct.channels.filter((c) => c.text.startsWith("🔗"))).toHaveLength(1);
    expect(ct.dms).toEqual([]);
    expect(eh.api.upserts).toHaveLength(1);
  });
});

describe("the approval gate (#258)", () => {
  it("a sweep's link job whose pair was taken off the list creates nobody unapproved", async () => {
    for (const newHire of [false, true]) {
      const store = await confirmed();
      if (newHire) store.pending.set(ME, { ctUserId: ME, ehEmployeeId: null, confirmedAt: 2 });
      else store.pending.delete(ME);
      const eh = handEntered();
      const ct = fakeCt(cloneUser());
      expect(await run(job("link"), store, eh, ct)).toEqual({ status: "skipped", reason: "onboarding pack not yet approved" });
      expect(eh.calls).toEqual([]);
      expect([...ct.dms, ...ct.channels]).toEqual([]);
    }
  });

  it("a leftover pair doesn't open the gate for someone synced before", async () => {
    const store = await confirmed({ row: { lastOutcome: "ok", ehEmployeeId: "555", externalId: String(ME) } });
    const eh = handEntered();
    expect((await run(job("profile_update"), store, eh, fakeCt(cloneUser()))).status).toBe("skipped");
    expect(eh.calls).toEqual([]);
  });

  it("new hires, on the Link list or not, still sync only once approved, whatever the state", async () => {
    for (const state of ["not_started", "trial", "released"] as const) {
      for (const onList of [false, true]) {
        const store = fakeGateway({}, false);
        store.linking.state = state;
        if (onList) store.pending.set(ME, { ctUserId: ME, ehEmployeeId: null, confirmedAt: 1 });
        const ct = fakeCt(cloneUser());
        const eh = fakeEh({ created: true });
        expect((await runSyncJob(job("profile_update"), deps({ store, eh, ct }))).status).toBe("skipped");
        expect([...eh.upserts, ...ct.dms, ...ct.channels]).toEqual([]);

        // Approved while linking is paused: created as today.
        expect((await runSyncJob(job("approval", 3000), deps({ store, eh, ct }))).status).toBe("synced");
        expect(eh.upserts).toHaveLength(1);
      }
    }
  });

  /** A Linked employee, never approved. */
  async function linked() {
    const mapped = applyFieldMap(cloneUser(), fieldMap);
    const baseline = await takeBaseline(mapped.payload, fieldMap, KEY, []);
    return fakeGateway({ ctUserId: ME, ehEmployeeId: TARGET, lastSyncedTs: 1000, lastOutcome: "ok", externalId: String(ME), lastPayloadHash: "at-link", linkedAt: 500, baseline }, false);
  }

  it("an unapproved Linked employee's address edit sends only the address, whatever the state", async () => {
    for (const state of ["not_started", "trial", "released"] as const) {
      const store = await linked();
      store.linking.state = state;
      const user = edited(42920715, "Preston");
      const eh = fakeEh({ id: Number(TARGET) });
      expect((await runSyncJob(job("profile_update"), deps({ store, eh, ct: fakeCt(user) }))).status).toBe("synced");
      expect(eh.upserts).toHaveLength(1);
      expect(Object.keys(eh.upserts[0]!.payload).every((k) => k.startsWith("residential"))).toBe(true);
    }
  });

  it("approving a Linked employee's pack with nothing changed writes nothing to EH and sends nothing", async () => {
    const store = await linked();
    const eh = fakeEh({ id: Number(TARGET) });
    const ct = fakeCt(cloneUser());
    expect((await runSyncJob(job("approval"), deps({ store, eh, ct }))).status).toBe("skipped");
    expect([...eh.upserts, ...ct.dms, ...ct.channels]).toEqual([]);
  });
});

/** A Linked employee whose Baseline is `pack`. */
async function linked(pack: ConnecteamUser, map = fieldMap) {
  const mapped = applyFieldMap(pack, map);
  const baseline = await takeBaseline(mapped.payload, map, KEY, mapped.issues.map((i) => i.ehField));
  return fakeGateway({ ctUserId: ME, ehEmployeeId: TARGET, lastSyncedTs: 1000, lastOutcome: "ok", externalId: String(ME), lastPayloadHash: "at-link", linkedAt: 500, baseline }, false);
}
/** Save these packs one after another; what EH was sent and who was messaged. */
async function saves(store: Store, packs: ConnecteamUser[], map = fieldMap) {
  const eh = fakeEh({ id: Number(TARGET) });
  const dms: unknown[] = [];
  const channels: string[] = [];
  let at = 2000;
  for (const pack of packs) {
    const ct = fakeCt(pack);
    await runSyncJob(job("profile_update", at++), deps({ store, eh, ct, fieldMap: map }));
    dms.push(...ct.dms);
    channels.push(...ct.channels.map((c) => c.text));
  }
  return { sent: eh.upserts.map((u) => u.payload), dms, channels };
}

describe("an incomplete bank account is held (#258)", () => {
  const NAME = 42921173;
  const BSB = 42923223;
  const NUMBER = 42921172;
  /** The synthetic pack with only these bank answers (null: blank). */
  const bank = (name: string | null, bsb: string | null, number: string | null, user = cloneUser()) =>
    edited(NAME, name ?? "", edited(BSB, bsb ?? "", edited(NUMBER, number ?? "", user)));
  const none = () => bank(null, null, null);

  const whole = { bankAccount1_AccountName: "Alex Example", bankAccount1_BSB: "063000", bankAccount1_AccountNumber: "11112222", bankAccount1_AllocatedPercentage: 100 };
  const oneByOne = () => [bank("Alex Example", null, null), bank("Alex Example", "063-000", null), bank("Alex Example", "063-000", "11112222")];

  it("filling it in one save at a time makes one write, with every field, and no Correction", async () => {
    expect(await saves(await linked(none()), oneByOne())).toEqual({ sent: [whole], dms: [], channels: [] });
  });

  it("the same when the field map requires the bank fields", async () => {
    const map = { ...fieldMap, fields: fieldMap.fields.map((f) => (f.eh.startsWith("bankAccount1_") ? { ...f, required: true } : f)) };
    expect(await saves(await linked(none(), map), oneByOne(), map)).toEqual({ sent: [whole], dms: [], channels: [] });
  });

  it("only the bank fields the map has need filling in", async () => {
    const map = { ...fieldMap, fields: fieldMap.fields.filter((f) => f.eh !== "bankAccount1_AccountName") };
    const { bankAccount1_AccountName: _name, ...rest } = whole;
    expect((await saves(await linked(none(), map), oneByOne(), map)).sent).toEqual([rest]);
  });

  it("another change in the same edit still goes", async () => {
    const r = await saves(await linked(none()), [edited(JOB_TITLE, "Team Lead", bank("Alex Example", null, null)), oneByOne()[2]!]);
    expect(r).toMatchObject({ dms: [], channels: [] });
    expect(r.sent[0]).toEqual({ jobTitle: "Team Lead" });
    expect(r.sent[1]).toMatchObject(whole);
  });

  it("a value EH can't take waits for the rest, then is a Correction as before", async () => {
    const store = await linked(none());
    expect(await saves(store, [bank(null, "not a BSB", null)])).toEqual({ sent: [], dms: [], channels: [] });
    const eh = fakeEh({ id: Number(TARGET) });
    const ct = fakeCt(bank("Alex Example", "not a BSB", "11112222"));
    expect((await runSyncJob(job("profile_update", 3000), deps({ store, eh, ct }))).status).toBe("correction");
    expect(eh.upserts).toEqual([]);
    expect(ct.dms).toHaveLength(1);
  });

  it("clearing a field filled in the Baseline still posts the cleared-field follow-up", async () => {
    const store = await linked(cloneUser());
    const r = await saves(store, [edited(BSB, "")]);
    expect(r.sent).toEqual([]);
    expect(r.dms).toEqual([]);
    expect(r.channels).toHaveLength(1);
    expect(r.channels[0]).toContain("bankAccount1_BSB");
  });

  it("at the link it isn't sent, the Link notice doesn't name it, and it goes whole once complete", async () => {
    const store = await confirmed({ atConfirm: none() });
    const eh = handEntered();
    const ct = fakeCt(edited(JOB_TITLE, "Team Lead", bank("Alex Example", "063-000", null)));

    expect((await run(job("link", 1000), store, eh, ct)).status).toBe("synced");

    const notice = ct.channels.find((c) => c.text.startsWith("🔗"))!.text;
    expect(notice).toContain("Sent from Connecteam: Job title.");
    expect(eh.api.upserts.map((u) => u.payload)).toEqual([{ jobTitle: "Team Lead" }]);
    expect(ct.dms).toEqual([]);

    expect((await saves(store, [edited(JOB_TITLE, "Team Lead", oneByOne()[2]!)])).sent).toEqual([whole]);
  });
});

describe("a part-filled address is held", () => {
  const STREET = 25145120;
  const SUBURB = 42920715;
  const STATE = 42920838;
  const POSTCODE = 42923224;
  /** The synthetic pack with only these address answers (null: blank). Its country has a default. */
  const address = (street: string | null, suburb: string | null, state: string | null, postcode: string | null, user = cloneUser()) =>
    edited(STREET, street === null ? "" : { address: street }, edited(SUBURB, suburb ?? "", edited(STATE, state === null ? "" : [{ id: 1, value: state }], edited(POSTCODE, postcode ?? "", user))));
  const none = () => address(null, null, null, null);
  const oneByOne = () => [
    address(null, "Richmond", null, null),
    address("1 Example Street", "Richmond", null, null),
    address("1 Example Street", "Richmond", "VIC", null),
    address("1 Example Street", "Richmond", "VIC", "3121"),
  ];
  const whole = { residentialStreetAddress: "1 Example Street", residentialSuburb: "Richmond", residentialState: "VIC", residentialPostCode: "3121", residentialCountry: "AU" };

  it("filling it in one save at a time makes one write, with every field, and no message", async () => {
    expect(await saves(await linked(none()), oneByOne())).toEqual({ sent: [whole], dms: [], channels: [] });
  });

  it("only the address fields the map has need filling in", async () => {
    const map = { ...fieldMap, fields: fieldMap.fields.filter((f) => f.eh !== "residentialState") };
    const { residentialState: _state, ...rest } = whole;
    expect((await saves(await linked(none(), map), [address("1 Example Street", "Richmond", null, null), address("1 Example Street", "Richmond", null, "3121")], map)).sent).toEqual([rest]);
  });

  it("another change in the same edit still goes", async () => {
    const r = await saves(await linked(none()), [edited(JOB_TITLE, "Team Lead", oneByOne()[0]!)]);
    expect(r).toEqual({ sent: [{ jobTitle: "Team Lead" }], dms: [], channels: [] });
  });

  it("a complete address still goes on any change to it", async () => {
    const r = await saves(await linked(oneByOne()[3]!), [address("2 Example Street", "Richmond", "VIC", "3121")]);
    expect(r.sent).toEqual([{ ...whole, residentialStreetAddress: "2 Example Street" }]);
  });

  it("clearing a field filled in the Baseline still posts the cleared-field follow-up", async () => {
    const r = await saves(await linked(oneByOne()[3]!), [oneByOne()[2]!]);
    expect(r).toMatchObject({ sent: [], dms: [] });
    expect(r.channels).toHaveLength(1);
    expect(r.channels[0]).toContain("residentialPostCode");
  });

  it("an overseas address isn't held: the admin is still told to enter it by hand", async () => {
    const r = await saves(await linked(none()), [address("1 Example Street", "Exampleville", "INTERNATIONAL", null)]);
    expect(r.channels.join()).toContain("INTERNATIONAL");
  });

  it("at the link it isn't sent, and the Link notice doesn't name it", async () => {
    const store = await confirmed({ atConfirm: none() });
    const eh = handEntered();
    const ct = fakeCt(edited(JOB_TITLE, "Team Lead", oneByOne()[0]!));
    expect((await run(job("link", 1000), store, eh, ct)).status).toBe("synced");
    expect(ct.channels.find((c) => c.text.startsWith("🔗"))!.text).toContain("Sent from Connecteam: Job title.");
    expect(eh.api.upserts.map((u) => u.payload)).toEqual([{ jobTitle: "Team Lead" }]);
    expect(ct.dms).toEqual([]);
  });

  it("a new hire's first sync still sends what they filled in, as before", async () => {
    const eh = fakeEh();
    await runSyncJob(job("approval", 1000), deps({ store: fakeGateway(), eh, ct: fakeCt(oneByOne()[0]!) }));
    expect(eh.upserts[0]!.payload).toMatchObject({ residentialSuburb: "Richmond" });
  });
});
