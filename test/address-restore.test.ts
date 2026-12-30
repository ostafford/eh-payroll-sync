/**
 * A Linked employee's address EH blanks, because it doesn't recognise the
 * suburb, is put back (ADR-0009), and what a crash or retry in between does
 * (ADR-0007). The old address is only ever in memory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyFieldMap, type ConnecteamUser } from "../src/mapping/apply.js";
import { handleDeadLetter, runSyncJob, type SyncDeps } from "../src/sync/consumer.js";
import { takeBaseline } from "../src/sync/baseline.js";
import type { SyncJob } from "../src/sync/job.js";
import { cloneUser, deps, fakeCt, fakeEh, fakeGateway, fieldMap, type CtFake, type EhFake, type EhStub } from "./support/sync-fakes.js";

const ME = 17760356;
const KEY = "test-baseline-key";
const SUBURB = 42920715;
const JOB_TITLE = 25145108;
const MINUTE = 60_000;

/** What EH holds before the edit. No word of it is in the employee's pack. */
const OLD = {
  residentialStreetAddress: "9 Former Lane",
  residentialAddressLine2: "Oldblock",
  residentialSuburb: "FORMERTON",
  residentialState: "TAS",
  residentialPostCode: "7999",
  residentialCountry: "Australia",
};
const OLD_VALUES = /former|oldblock|7999/i;

const job = (eventTimestamp = 2000): SyncJob => ({ reason: "profile_update", ctUserId: ME, eventTimestamp });

/** The synthetic pack with these answers changed. */
const pack = (answers: Record<number, unknown>): ConnecteamUser => {
  const user = cloneUser();
  for (const [id, value] of Object.entries(answers)) user.customFields.find((f) => f.customFieldId === Number(id))!.value = value;
  return user;
};
const badSuburb = () => pack({ [SUBURB]: "Nosuchplace" });

async function linked() {
  const mapped = applyFieldMap(cloneUser(), fieldMap);
  return fakeGateway({
    ctUserId: ME,
    ehEmployeeId: "40213",
    externalId: String(ME),
    lastSyncedTs: 1000,
    linkedAt: 500,
    lastOutcome: "ok",
    baseline: await takeBaseline(mapped.payload, fieldMap, KEY, mapped.issues.map((i) => i.ehField), mapped.smsfAbn),
  });
}
type Store = Awaited<ReturnType<typeof linked>>;

const demoEh = (stub: EhStub = {}) => fakeEh({ id: 40213, current: OLD, unknownSuburbs: ["Nosuchplace"], ...stub });

/** The address EH holds now. */
const addressIn = (eh: EhFake) => Object.fromEntries(Object.keys(OLD).map((k) => [k, eh.record()[k]]));

const run = (store: Store, eh: EhFake, ct: CtFake, at = MINUTE * 100, j = job()) =>
  runSyncJob(j, deps({ store, eh: eh as unknown as SyncDeps["eh"], ct, now: () => at }));

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
});
afterEach(() => vi.restoreAllMocks());

describe("EH blanks a Linked employee's address", () => {
  it("the old address is put back, the employee gets a Correction, and the Baseline stays", async () => {
    const store = await linked();
    const before = structuredClone(store.rows.get(ME)!.baseline);
    const eh = demoEh();
    const ct = fakeCt(badSuburb());

    const out = await run(store, eh, ct);

    expect(out).toMatchObject({ status: "correction", reason: "correction: residentialSuburb" });
    expect(addressIn(eh)).toEqual(OLD);
    expect(ct.dms).toHaveLength(1);
    expect(ct.dms[0]!.text).toContain("residential address");
    expect(ct.channels).toEqual([]);
    expect(store.rows.get(ME)!.baseline).toEqual(before);
  });

  it.each([
    "Basic Details are incomplete. If an employee is onboarding via Self Setup, they will receive a notification",
    "Pay Run Defaults are incomplete",
  ])("the Correction is about the address when EH says: %s", async (detailedStatus) => {
    const store = await linked();
    const before = structuredClone(store.rows.get(ME)!.baseline);
    const ct = fakeCt(badSuburb());

    const out = await run(store, demoEh({ status: "Incomplete", detailedStatus }), ct);

    expect(out.status).toBe("correction");
    expect(ct.dms.map((d) => d.text).join()).toContain("residential address");
    expect(ct.dms.map((d) => d.text).join()).not.toContain("legal name");
    expect(store.rows.get(ME)!.baseline).toEqual(before);
  });

  it("with no address in EH before, nothing is put back and the Correction still goes", async () => {
    const eh = demoEh({ current: {} });
    const ct = fakeCt(badSuburb());

    expect((await run(await linked(), eh, ct)).status).toBe("correction");
    expect(eh.upserts).toHaveLength(1);
    expect(ct.dms).toHaveLength(1);
  });

  it("an address EH takes is written once, and the Baseline moves", async () => {
    const store = await linked();
    const before = store.rows.get(ME)!.baseline!.units.residentialAddress;
    const eh = demoEh();

    expect((await run(store, eh, fakeCt(pack({ [SUBURB]: "Brunswick" })))).status).toBe("synced");
    expect(eh.upserts).toHaveLength(1);
    expect(eh.record()).toMatchObject({ residentialSuburb: "Brunswick" });
    expect(store.rows.get(ME)!.baseline!.units.residentialAddress).not.toBe(before);
  });

  it("an edit that leaves the address alone reads and writes no address", async () => {
    const eh = demoEh();
    await run(await linked(), eh, fakeCt(pack({ [JOB_TITLE]: "Team Lead" })));
    expect(eh.upserts.map((u) => u.payload)).toEqual([{ jobTitle: "Team Lead" }]);
    expect(addressIn(eh)).toEqual(OLD);
  });

  it("a new hire's sync isn't changed: nothing is put back", async () => {
    const eh = demoEh();
    await run(fakeGateway(), eh, fakeCt(badSuburb()));
    expect(eh.upserts).toHaveLength(1);
  });
});

/** Every message sent, every row kept and every line logged. */
const everythingOut = (store: Store, ct: CtFake) =>
  [JSON.stringify([...store.rows, ...store.meta, ...store.counters, ...store.pending, ...store.rollups, store.log]), JSON.stringify([ct.dms, ct.channels]), ...logs].join("\n");

const lostAlerts = (ct: CtFake) => ct.channels.filter((c) => c.text.includes("may no longer hold"));

/** Dies like an evicted Worker: from the `at`-th call on, every call throws. `after`: that call still takes effect. */
function crashing(at: number, after: boolean, only?: string) {
  let n = 0;
  const state = { armed: true, reached: false };
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, name) {
        const v = Reflect.get(t, name) as unknown;
        if (typeof v !== "function" || name === "record") return v;
        return async (...args: unknown[]) => {
          if (!state.armed || (only && name !== only && !state.reached)) return (v as (...a: unknown[]) => unknown).apply(t, args);
          n++;
          if (n > at || (n === at && !after)) {
            state.reached = true;
            throw new Error("evicted");
          }
          const out = await (v as (...a: unknown[]) => unknown).apply(t, args);
          if (n === at) {
            state.reached = true;
            throw new Error("evicted");
          }
          return out;
        };
      },
    });
  return { state, wrap };
}

/** Redeliver the job as the queue does, until it no longer asks for a retry. */
async function redeliver(store: Store, eh: EhFake, ct: CtFake, from: number) {
  let at = from;
  for (const wait of [30, 60, 120, 240, 480]) {
    at += wait * 1000;
    const out = await run(store, eh, ct, at);
    if (out.status !== "retry") return out;
  }
  throw new Error("retries exhausted");
}

describe("the job crashes partway (ADR-0007)", () => {
  it.each([false, true])("wherever it dies, the old address is back or the admin is told once (call took effect: %s)", async (after) => {
    let died = 0;
    let lost = 0;
    for (let at = 1; ; at++) {
      const store = await linked();
      const eh = demoEh();
      const ct = fakeCt(badSuburb());
      const { state, wrap } = crashing(at, after);
      const start = MINUTE * 100;
      await run(wrap(store), wrap(eh), wrap(ct), start).catch(() => {});
      state.armed = false;
      if (!state.reached) break;
      died++;

      await redeliver(store, eh, ct, start);

      const back = JSON.stringify(addressIn(eh)) === JSON.stringify(OLD);
      expect(lostAlerts(ct).length, `died at call ${at}`).toBe(back ? 0 : 1);
      if (!back) lost++;
      expect(ct.dms.length, `died at call ${at}`).toBeLessThanOrEqual(1);
      expect(everythingOut(store, ct)).not.toMatch(OLD_VALUES);
      expect([...store.meta].filter(([k, v]) => k.startsWith("address_write") && v > 0)).toEqual([]);
    }
    expect(died).toBeGreaterThan(8);
    // Only between EH taking the bad write and taking the old address back.
    expect(lost).toBeGreaterThan(0);
    expect(lost).toBeLessThanOrEqual(3);
  });

  /** EH took the bad write and the job died: the next call after it never happens. */
  async function diedAfterBadWrite() {
    const store = await linked();
    const eh = demoEh();
    const { state, wrap } = crashing(1, true, "upsertByExternalId");
    const start = MINUTE * 100;
    await expect(run(wrap(store), wrap(eh), wrap(fakeCt(badSuburb())), start)).rejects.toThrow("evicted");
    state.armed = false;
    return { store, eh, start };
  }

  it("the employee puts their old suburb back before the retry: the admin is still told", async () => {
    const { store, eh, start } = await diedAfterBadWrite();
    const row = store.rows.get(ME)!;
    const { payloadHash } = await import("../src/sync/canonical.js");
    const mapped = applyFieldMap(cloneUser(), fieldMap);
    store.rows.set(ME, { ...row, lastPayloadHash: await payloadHash(mapped.smsfAbn ? { ...mapped.payload, smsfAbn: mapped.smsfAbn } : mapped.payload) });
    const ct = fakeCt(cloneUser());

    await run(store, eh, ct, start + 2 * MINUTE);

    expect(lostAlerts(ct)).toHaveLength(1);
  });

  it("someone re-entered the address in EH meanwhile: nobody is alerted, and theirs is the one kept", async () => {
    const { store, eh, start } = await diedAfterBadWrite();
    const byHand = { ...OLD, residentialSuburb: "HANDTOWN" };
    Object.assign(eh.record(), byHand);
    const ct = fakeCt(badSuburb());

    expect((await run(store, eh, ct, start + 2 * MINUTE)).status).toBe("correction");
    expect(lostAlerts(ct)).toEqual([]);
    expect(addressIn(eh)).toEqual(byHand);
  });

  it("another job for them within the minute waits: the first may be about to put it back", async () => {
    const { store, eh, start } = await diedAfterBadWrite();
    const ct = fakeCt(badSuburb());
    const writes = eh.upserts.length;

    expect((await run(store, eh, ct, start + 5_000, job(3000))).status).toBe("retry");
    expect(eh.upserts).toHaveLength(writes);
    expect(ct.channels).toEqual([]);
  });

  /** Run `first`, letting `second` run in full just before its `at`-th call to anything. False once `first` makes fewer calls. */
  async function interleaved(at: number, second: () => Promise<unknown>, first: (wrap: <T extends object>(t: T) => T) => Promise<unknown>) {
    let n = 0;
    const wrap = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(t, name) {
          const v = Reflect.get(t, name) as unknown;
          if (typeof v !== "function" || name === "record") return v;
          return async (...args: unknown[]) => {
            if (++n === at) await second();
            return (v as (...a: unknown[]) => unknown).apply(t, args);
          };
        },
      });
    await first(wrap);
    return n >= at;
  }

  it.each(["Nosuchplace", "Brunswick"])("two jobs overlap at any point, the later one's suburb %s: no address is lost and nobody is alerted", async (later) => {
    const start = MINUTE * 100;
    for (let at = 1; ; at++) {
      const store = await linked();
      const eh = demoEh();
      // Connecteam holds the later edit from the moment the second job runs.
      let user = badSuburb();
      const ct = Object.assign(fakeCt(null), { getUser: async () => ({ outcome: "ok", data: user }) }) as CtFake;
      const second = async () => {
        user = pack({ [SUBURB]: later });
        await run(store, eh, ct, start, job(3000));
      };
      if (!(await interleaved(at, second, (wrap) => run(wrap(store), wrap(eh), wrap(ct), start)))) break;
      for (const j of [job(), job(3000)]) {
        for (let i = 1; i < 6 && (await run(store, eh, ct, start + i * 2 * MINUTE, j)).status === "retry"; i++);
      }

      if (later === "Brunswick") expect(eh.record(), `at call ${at}`).toMatchObject({ residentialSuburb: "Brunswick" });
      else expect(addressIn(eh), `at call ${at}`).toEqual(OLD);
      expect(lostAlerts(ct), `at call ${at}`).toEqual([]);
    }
  });

  it("a job that starts writing while another has the address blank waits, so it can't lose it", async () => {
    const start = MINUTE * 100;
    const store = await linked();
    const eh = demoEh();
    const ct = fakeCt(badSuburb());
    let goOn = () => {};
    const paused = new Promise<void>((resolve) => (goOn = resolve));
    let blanked = () => {};
    const isBlank = new Promise<void>((resolve) => (blanked = resolve));

    // The first job stops between EH blanking the address and it going back.
    let writes = 0;
    const slow = Object.assign(Object.create(eh) as EhFake, {
      async upsertByExternalId(...a: Parameters<EhFake["upsertByExternalId"]>) {
        if (++writes === 2) {
          blanked();
          await paused;
        }
        return eh.upsertByExternalId(...a);
      },
    });
    let first: Promise<unknown> = Promise.resolve();
    // The second one gets past its opening check, then the first one starts.
    const late = Object.assign(Object.create(store) as Store, {
      async swapMarker(...a: Parameters<Store["swapMarker"]>) {
        first = run(store, slow, ct, start);
        await isBlank;
        return store.swapMarker(...a);
      },
    });
    // If it writes at all, it's after the first has put the address back.
    const lateEh = Object.assign(Object.create(eh) as EhFake, {
      async upsertByExternalId(...a: Parameters<EhFake["upsertByExternalId"]>) {
        goOn();
        await first;
        return eh.upsertByExternalId(...a);
      },
    });

    const second = await run(late, lateEh, ct, start, job(3000));
    goOn();
    await first;

    expect(second.status).toBe("retry");
    expect(addressIn(eh)).toEqual(OLD);
    expect(ct.channels).toEqual([]);
  });

  /** `store` as one job sees it: `then` runs in full just before its first call to `method`. */
  const before = <T extends object>(target: T, method: string, then: () => Promise<unknown>): T => {
    let ran = false;
    return new Proxy(target, {
      get(t, name) {
        const v = Reflect.get(t, name) as unknown;
        if (name !== method) return v;
        return async (...args: unknown[]) => {
          if (!ran) {
            ran = true;
            await then();
          }
          return (v as (...a: unknown[]) => unknown).apply(t, args);
        };
      },
    });
  };

  it("two jobs find a dead job's marker, and one has the address blank while the other checks: no alert, and only one writes", async () => {
    const start = MINUTE * 100;
    const store = await linked();
    const eh = demoEh();
    const ct = fakeCt(badSuburb());
    store.meta.set(`address_write:${ME}`, start - 5 * MINUTE);
    let goOn = () => {};
    const paused = new Promise<void>((resolve) => (goOn = resolve));
    let blanked = () => {};
    const isBlank = new Promise<void>((resolve) => (blanked = resolve));
    let writes = 0;
    const slow = Object.assign(Object.create(eh) as EhFake, {
      async upsertByExternalId(...a: Parameters<EhFake["upsertByExternalId"]>) {
        if (++writes === 2) {
          blanked();
          await paused;
        }
        return eh.upsertByExternalId(...a);
      },
    });
    let first: Promise<unknown> = Promise.resolve();
    const checking = before(eh, "getByExternalId", async () => {
      first = run(store, slow, ct, start);
      await isBlank;
    });

    const second = await run(store, checking, fakeCt(pack({ [SUBURB]: "Brunswick" })), start, job(3000));
    goOn();
    await first;

    expect(second.status).toBe("retry");
    expect(addressIn(eh)).toEqual(OLD);
    expect(lostAlerts(ct)).toEqual([]);
    expect([...store.meta].filter(([k]) => k.startsWith("notice:address_lost"))).toEqual([]);
  });

  it("with no address in EH, a second job waits as well, so the first can't blank what it writes", async () => {
    const start = MINUTE * 100;
    const store = await linked();
    const eh = demoEh({ current: {} });
    const good = fakeCt(pack({ [SUBURB]: "Brunswick" }));
    let second: { status: string } | undefined;
    const first = before(eh, "upsertByExternalId", async () => {
      second = await run(store, eh, good, start, job(3000));
    });

    await run(store, first, fakeCt(badSuburb()), start);
    expect(second!.status).toBe("retry");

    expect((await run(store, eh, good, start + 30_000, job(3000))).status).toBe("synced");
    expect(eh.record()).toMatchObject({ residentialSuburb: "Brunswick" });
  });

  it("they were deleted in Connecteam before the retry: the admin is still told", async () => {
    const { store, eh, start } = await diedAfterBadWrite();
    const ct = fakeCt(null);

    // No Connecteam user any more, so the sync itself has nothing to do.
    expect((await run(store, eh, ct, start + 2 * MINUTE)).status).toBe("skipped");
    expect(lostAlerts(ct)).toHaveLength(1);
  });

  it("a failed alert is sent by the next retry", async () => {
    const { store, eh, start } = await diedAfterBadWrite();
    const ct = fakeCt(badSuburb());
    ct.failSends.set("chan-1", 1);

    expect((await run(store, eh, ct, start + 2 * MINUTE)).status).toBe("retry");
    expect(ct.channels).toEqual([]);
    expect((await run(store, eh, ct, start + 4 * MINUTE)).status).toBe("correction");
    expect(lostAlerts(ct)).toHaveLength(1);
  });
});

const DOWN = { outcome: "retryable", status: 503, detail: "9 Former Lane, FORMERTON echoed by EH" } as const;

/** Fail the calls of one kind whose number (from 1) is in `fail`. `applied`: EH does the write anyway. */
function failing(eh: EhFake, name: "upsertByExternalId" | "getByExternalId", fail: (n: number) => boolean, opts: { applied?: boolean; throws?: boolean } = {}): EhFake {
  let n = 0;
  return new Proxy(eh, {
    get(t, key) {
      const v = Reflect.get(t, key) as unknown;
      if (key !== name) return v;
      return async (...args: unknown[]) => {
        const bad = fail(++n);
        const out = !bad || opts.applied ? await (v as (...a: unknown[]) => unknown).apply(t, args) : undefined;
        if (bad && opts.throws) throw new Error("cut off");
        return bad ? DOWN : out;
      };
    },
  });
}

describe("EH fails while an address is being written", () => {
  const start = MINUTE * 100;

  it("putting it back is tried again within the job", async () => {
    const store = await linked();
    const eh = demoEh();
    const ct = fakeCt(badSuburb());

    const out = await run(store, failing(eh, "upsertByExternalId", (n) => n === 2 || n === 3), ct);

    expect(out.status).toBe("correction");
    expect(addressIn(eh)).toEqual(OLD);
    expect(ct.channels).toEqual([]);
  });

  it("it can't be put back at all: the retry tells the admin, then the employee, once each", async () => {
    const store = await linked();
    const eh = demoEh();
    const ct = fakeCt(badSuburb());

    expect((await run(store, failing(eh, "upsertByExternalId", (n) => n > 1), ct, start)).status).toBe("retry");
    expect((await run(store, eh, ct, start + 30_000)).status).toBe("correction");

    expect(lostAlerts(ct)).toHaveLength(1);
    expect(ct.dms).toHaveLength(1);
    expect(everythingOut(store, ct)).not.toMatch(OLD_VALUES);
  });

  it("EH doesn't recognise the old suburb either: its 200 isn't believed, and the admin is told", async () => {
    const store = await linked();
    const eh = demoEh({ unknownSuburbs: ["Nosuchplace", "FORMERTON"] });
    const ct = fakeCt(badSuburb());

    expect((await run(store, eh, ct, start)).status).toBe("retry");
    await redeliver(store, eh, ct, start);

    expect(lostAlerts(ct)).toHaveLength(1);
  });

  it.each([{ throws: false }, { throws: true }])("the write's answer is lost but EH applied it: the old address is back before the retry (%o)", async ({ throws }) => {
    const store = await linked();
    const eh = demoEh();
    const ct = fakeCt(badSuburb());

    expect((await run(store, failing(eh, "upsertByExternalId", (n) => n === 1, { applied: true, throws }), ct, start)).status).toBe("retry");
    expect(addressIn(eh)).toEqual(OLD);
    expect((await run(store, eh, ct, start + 30_000)).status).toBe("correction");

    expect(addressIn(eh)).toEqual(OLD);
    expect(ct.channels).toEqual([]);
  });

  it("a write that timed out lands after the job checked: the retry finds it and tells the admin", async () => {
    const store = await linked();
    const eh = demoEh();
    const ct = fakeCt(badSuburb());

    expect((await run(store, failing(eh, "upsertByExternalId", (n) => n === 1), ct, start)).status).toBe("retry");
    expect(addressIn(eh)).toEqual(OLD);
    await eh.upsertByExternalId(String(ME), { residentialSuburb: "Nosuchplace" });
    await run(store, eh, ct, start + 30_000);

    expect(lostAlerts(ct)).toHaveLength(1);
  });

  it("the read-back fails: the old address goes back, the Baseline stays, and the retry sends the new one", async () => {
    const store = await linked();
    const before = structuredClone(store.rows.get(ME)!.baseline);
    const eh = demoEh();
    const ct = fakeCt(pack({ [SUBURB]: "Brunswick" }));

    // The 1st read is the old address, the 2nd the read-back.
    expect((await run(store, failing(eh, "getByExternalId", (n) => n === 2), ct, start)).status).toBe("retry");
    expect(addressIn(eh)).toEqual(OLD);
    expect(store.rows.get(ME)!.baseline).toEqual(before);

    expect((await run(store, eh, ct, start + 30_000)).status).toBe("synced");
    expect(eh.record()).toMatchObject({ residentialSuburb: "Brunswick" });
    expect(ct.channels).toEqual([]);
  });

  it("an old address with only a street and a country is put back too", async () => {
    const abroad = { residentialStreetAddress: "9 Former Lane", residentialCountry: "New Zealand", residentialAddressIsOverseas: true };
    const eh = demoEh({ current: abroad });

    expect((await run(await linked(), eh, fakeCt(badSuburb()))).status).toBe("correction");
    expect(eh.record()).toMatchObject(abroad);
  });

  it("reading the old address is cut off: nothing was written, so nothing is left to check", async () => {
    const store = await linked();
    const eh = demoEh();

    expect((await run(store, failing(eh, "getByExternalId", (n) => n === 1, { throws: true }), fakeCt(badSuburb()))).status).toBe("retry");
    expect(eh.upserts).toEqual([]);
    expect([...store.meta].filter(([k, v]) => k.startsWith("address_write") && v > 0)).toEqual([]);
  });

  it("EH rejects the write: a Correction as before, and nothing left to check", async () => {
    const store = await linked();
    const rejected = { outcome: "validation", status: 400, issues: [{ field: "residentialPostCode", reason: "too long" }] };
    const eh = demoEh({ write: rejected, unknownSuburbs: [] });

    expect((await run(store, eh, fakeCt(badSuburb()))).reason).toBe("correction: residentialPostCode");
    expect(eh.upserts).toHaveLength(1);
    expect([...store.meta].filter(([k, v]) => k.startsWith("address_write") && v > 0)).toEqual([]);
  });
});

describe("every retry fails after the address was blanked", () => {
  const dead = (store: Store, ct: CtFake, at: number) => handleDeadLetter(job(), deps({ store, ct, now: () => at }));

  it("the admin is told about the address as well, and a later sync doesn't repeat it", async () => {
    const store = await linked();
    const eh = demoEh();
    const ct = fakeCt(badSuburb());
    const start = MINUTE * 100;
    await run(store, failing(eh, "upsertByExternalId", (n) => n > 1), ct, start);

    await dead(store, ct, start + 16 * MINUTE);
    await dead(store, ct, start + 17 * MINUTE);
    expect(lostAlerts(ct)).toHaveLength(1);
    expect(ct.channels).toHaveLength(2);

    await run(store, eh, ct, start + 60 * MINUTE, job(3000));
    expect(lostAlerts(ct)).toHaveLength(1);
    expect(everythingOut(store, ct)).not.toMatch(OLD_VALUES);
  });

  it("says nothing about an address when none was being written", async () => {
    const ct = fakeCt(cloneUser());
    await dead(await linked(), ct, MINUTE * 100);
    expect(ct.channels).toHaveLength(1);
    expect(lostAlerts(ct)).toEqual([]);
  });
});
