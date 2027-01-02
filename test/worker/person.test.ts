/**
 * Unlinking someone, and leaving one person out (#312, ADR-0021), against real
 * local D1: the admin's own steps, then what the sync does next.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConnecteamUser } from "../../src/connecteam/types.js";
import { runRecheck } from "../../src/cron/recheck.js";
import { runSweep } from "../../src/cron/sweep.js";
import { SyncStore } from "../../src/db/store.js";
import type { EhEmployee } from "../../src/eh/types.js";
import { buildHealth } from "../../src/health.js";
import { loadFieldMap } from "../../src/mapping/loader.js";
import { deriveRosterEntry, leftOutLabel } from "../../src/status/roster.js";
import { applyFieldMap } from "../../src/mapping/apply.js";
import { takeBaseline } from "../../src/sync/baseline.js";
import { runSyncJob, type SyncDeps } from "../../src/sync/consumer.js";
import type { SyncJob } from "../../src/sync/job.js";
import { PART_FILLED_WAIT_MS, notePartFilled, postPartFilled } from "../../src/sync/waiting.js";
import { releaseLinkingSql } from "../../scripts/lib/link-changes.js";
import { runPerson, type PersonDeps } from "../../scripts/lib/person.js";
import { syntheticUser } from "../fixtures/connecteam-user.js";

const fieldMap = loadFieldMap("_example");
const store = new SyncStore(env.DB);
const ID = syntheticUser.userId;
const NOW = 1_800_000_000_000;
const exec = async (sql: string) => void (await env.DB.batch(sql.split("\n").map((s) => env.DB.prepare(s))));
const all = async (sql: string) => (await env.DB.prepare(sql).all()).results;

/** EH's employees by id, and every write to them. */
function world(eh: Record<string, Partial<EhEmployee>> = { "987": { externalId: String(ID) } }) {
  const writes: Array<{ id: string; payload: Record<string, unknown> }> = [];
  const channel: string[] = [];
  const dms: string[] = [];
  const users = [structuredClone(syntheticUser) as unknown as ConnecteamUser];
  const record = (id: string) => (eh[id] ? ({ id: Number(id), status: "Active", ...eh[id] } as EhEmployee) : null);
  const ct = {
    getUser: async () => ({ outcome: "ok" as const, data: users[0]! }),
    getPayRate: async () => ({ outcome: "ok" as const, data: null }),
    sendDirectMessage: async (_: number, text: string) => (dms.push(text), { outcome: "ok" as const, data: null }),
    sendChannelMessage: async (_: string, text: string) => (channel.push(text), { outcome: "ok" as const, data: null }),
  };
  const sync: SyncDeps = {
    store,
    fieldMap,
    baselineKey: "k",
    adminChannelId: "chan",
    now: () => NOW,
    ct: ct as unknown as SyncDeps["ct"],
    eh: {
      getByExternalId: async (key: string) => ({ outcome: "ok", data: record(Object.keys(eh).find((id) => eh[id]!.externalId === key) ?? "") }),
      getEmployee: async (id: string) => ({ outcome: "ok", data: record(id) }),
      setExternalId: async (id: string, externalId: string) => {
        writes.push({ id, payload: { externalId } });
        eh[id]!.externalId = externalId;
        return { outcome: "ok", data: null };
      },
      upsertByExternalId: async (externalId: string, payload: Record<string, unknown>, current?: EhEmployee | null) => {
        const id = String(current?.id ?? 555);
        writes.push({ id, payload });
        eh[id] = { ...eh[id], ...payload, externalId };
        return { outcome: "ok", data: { id: Number(id), status: "Active", detailedStatus: null, operationType: null, created: !current } };
      },
      findEmployees: async () => ({ outcome: "ok", data: [] }),
      listSuperFunds: async () => ({ outcome: "ok", data: [] }),
    } as unknown as SyncDeps["eh"],
  };
  const out: string[] = [];
  /** Runs `npm run person` with these answers; any more questions get a no. */
  const person = (args: string[], answers: Array<boolean | (() => boolean)> = [true]) => {
    const deps: PersonDeps = {
      users: async () => users,
      query: all,
      execute: exec,
      ehEmployee: async (id) => record(id),
      confirm: async (q) => {
        out.push(q);
        const a = answers.shift() ?? false;
        return typeof a === "function" ? a() : a;
      },
      print: (line) => out.push(line),
      now: () => NOW,
      fieldMap,
    };
    return runPerson(args, deps);
  };
  const job = (at: number, reason: SyncJob["reason"] = "profile_update") => runSyncJob({ reason, ctUserId: ID, eventTimestamp: at }, sync);
  return { eh, writes, channel, dms, users, out, text: () => out.join("\n"), person, job, sync };
}

/** What the next minute's sweep queues. */
async function sweep(): Promise<SyncJob[]> {
  const jobs: SyncJob[] = [];
  await runSweep({
    packId: 1,
    listAssignments: async () => ({ outcome: "ok", data: [] }),
    rateLimit: () => null,
    readState: () => store.readOnboardingState(),
    writeState: async () => {},
    listUnsyncedLinks: () => store.listUnsyncedLinks(),
    markLinksQueued: (ids) => store.markLinksQueued(ids),
    enqueue: async (j) => void jobs.push(...j),
    now: () => NOW,
  });
  return jobs;
}

async function link(over: { externalId?: string; jobTitle?: string } = {}) {
  const mapped = applyFieldMap(syntheticUser, fieldMap);
  const baseline = await takeBaseline({ ...mapped.payload, ...(over.jobTitle ? { jobTitle: over.jobTitle } : {}) }, fieldMap, "k", [], mapped.smsfAbn);
  await store.completeLink(
    { ctUserId: ID, ehEmployeeId: "987", lastSyncedTs: 1, lastPayloadHash: "h", lastOutcome: "ok", externalId: over.externalId ?? String(ID) },
    1,
    baseline,
  );
  await store.appendSyncLog({ ctUserId: ID, at: 1, outcome: "ok", detail: "linked" });
}
const entry = async () => (await store.listRosterRows()).filter((r) => r.ctUserId === ID).map(deriveRosterEntry)[0];

beforeEach(async () => {
  const tables = ["employee_map", "pending_link", "unlinked_user", "unlinked_from", "not_included", "sync_log", "sync_meta", "onboarding_state", "archived_user", "link_trial", "notice_rollup"];
  await env.DB.batch(tables.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

describe("unlinking someone", () => {
  it("changes nothing without a yes", async () => {
    await link();
    const w = world();
    expect(await w.person(["unlink", String(ID)], [false])).toBe(false);
    expect((await store.getEmployeeLink(ID))?.linkedAt).toBe(1);
    expect(await store.unlinkedFrom(ID)).toBeNull();
  });

  it("holds them: no edit, approval, sweep or recheck does anything, and they're waiting on the admin", async () => {
    await link();
    await store.writeOnboardingState([{ id: 1, userId: ID, status: "completed", isWaitingApproval: false }], 1);
    const w = world();
    expect(await w.person(["unlink", String(ID)])).toBe(true);
    for (const reason of ["profile_update", "approval"] as const) expect(await w.job(NOW, reason)).toMatchObject({ status: "skipped" });
    expect(await sweep()).toEqual([]);
    expect([w.writes, w.channel, w.dms]).toEqual([[], [], []]);
    expect(await entry()).toMatchObject({ state: "waiting_on_admin", reasons: [expect.stringContaining("unlinked from EH employee 987")] });
    expect((await entry())?.linked).toBeUndefined();
    expect((await buildHealth(env)).ops).toMatchObject({ linked: 0, held: 1 });
  });

  it("has the admin clear the Payroll ID in EH, and checks it's gone", async () => {
    await link();
    const w = world();
    await w.person(["unlink", String(ID)], [true, true, () => ((w.eh["987"]!.externalId = null), true)]);
    expect(w.text()).toContain(`clear the External ID (${ID})`);
    expect(w.text()).toContain("EH still has it.");
    expect(w.text()).toContain("It's gone.");
    expect(w.writes).toEqual([]);
  });

  it("leaves a Payroll ID that came from a Connecteam field alone", async () => {
    await link({ externalId: "PAY-7" });
    const w = world({ "987": { externalId: "PAY-7" } });
    await w.person(["unlink", String(ID)]);
    expect(w.text()).toContain("Leave EH employee 987's External ID as it is");
    expect(w.text()).not.toContain("clear the External ID");
  });

  it("is undone by linking them again: the sweep links them, and their edits sync", async () => {
    await link();
    await exec(releaseLinkingSql(1));
    const w = world();
    await w.person(["unlink", String(ID)]);
    await store.savePendingLink({ ctUserId: ID, ehEmployeeId: "987", confirmedAt: NOW + 1 });
    expect(await sweep()).toEqual([{ reason: "link", ctUserId: ID, eventTimestamp: NOW }]);
    expect(await w.job(NOW, "link")).toMatchObject({ status: "synced" });
    expect(w.writes).toEqual([]);
    expect((await store.getEmployeeLink(ID))?.ehEmployeeId).toBe("987");
    expect(await store.unlinkedFrom(ID)).toBeNull();
  });

  it("lets them link to the right EH employee, with only the Payroll ID written", async () => {
    await link();
    await exec(releaseLinkingSql(1));
    const w = world({ "987": { externalId: String(ID) }, "654": { externalId: null } });
    await w.person(["unlink", String(ID)], [true, () => ((w.eh["987"]!.externalId = null), true)]);
    await store.savePendingLink({ ctUserId: ID, ehEmployeeId: "654", confirmedAt: NOW + 1 });
    await w.job(NOW, "link");
    expect(w.writes).toEqual([{ id: "654", payload: { externalId: String(ID) } }]);
  });

  it("marked a new hire, creates them once and never writes to the old record; the recheck runs them once they're decided", async () => {
    await link();
    await store.writeOnboardingState([{ id: 1, userId: ID, status: "completed", isWaitingApproval: false }], 1);
    const w = world();
    await w.person(["unlink", String(ID)]);
    await store.savePendingLink({ ctUserId: ID, ehEmployeeId: null, confirmedAt: NOW + 1 });
    expect(await store.listHeldLinks()).toEqual([ID]);
    expect(await w.job(NOW, "approval")).toMatchObject({ status: "held" });
    expect(w.writes).toEqual([]);
    w.eh["987"]!.externalId = null;
    expect(await w.job(NOW + 1, "approval")).toMatchObject({ ehEmployeeId: "555" });
    expect(w.writes.map((x) => x.id)).toEqual(["555"]);
    expect((await store.getEmployeeLink(ID))?.ehEmployeeId).toBe("555");
  });

  it("isn't undone by a job that was already running", async () => {
    await link();
    const w = world();
    await w.person(["unlink", String(ID)]);
    await store.saveEmployeeLink({ ctUserId: ID, ehEmployeeId: "987", lastSyncedTs: 9, lastPayloadHash: "late", lastOutcome: "ok" });
    expect(await store.getEmployeeLink(ID)).toMatchObject({ ehEmployeeId: null, lastOutcome: "existing_match" });
  });

  it("waits while the sync is changing their address, and says to check one that never finished", async () => {
    await link();
    const w = world();
    await store.setMarker(`address_write:${ID}`, NOW - 1000);
    expect(await w.person(["unlink", String(ID)])).toBe(false);
    expect(await store.unlinkedFrom(ID)).toBeNull();
    await store.setMarker(`address_write:${ID}`, NOW - 3_600_000);
    expect(await w.person(["unlink", String(ID)])).toBe(true);
    expect(w.text()).toContain("Check EH employee 987's address");
  });

  it("finishes one that was cut off partway, when it's run again", async () => {
    await link();
    await env.DB.prepare("INSERT INTO unlinked_from VALUES (?, '987', 1)").bind(ID).run();
    const w = world();
    expect(await w.job(NOW)).toMatchObject({ status: "skipped" });
    expect(await w.person(["unlink", String(ID)])).toBe(true);
    expect((await store.getEmployeeLink(ID))?.ehEmployeeId).toBeNull();
  });

  it("cut off partway and run again, never creates someone whose old \"new hire\" answer was still there", async () => {
    await store.saveEmployeeLink({ ctUserId: ID, ehEmployeeId: "987", lastSyncedTs: 1, lastPayloadHash: "h", lastOutcome: "ok", externalId: String(ID) });
    await store.writeOnboardingState([{ id: 1, userId: ID, status: "completed", isWaitingApproval: false }], 1);
    await store.savePendingLink({ ctUserId: ID, ehEmployeeId: null, confirmedAt: 1 });
    await env.DB.prepare("INSERT INTO unlinked_from VALUES (?, '987', 50)").bind(ID).run();
    const w = world();
    await w.job(NOW, "approval");
    await w.person(["unlink", String(ID)], [() => ((w.eh["987"]!.externalId = null), true), true]);
    await w.job(NOW + 1, "approval");
    expect(w.writes).toEqual([]);
    expect(await store.getPendingLink(ID)).toBeNull();
  });

  it("run again after the admin has decided, leaves the decision", async () => {
    await link();
    const w = world();
    await w.person(["unlink", String(ID)]);
    await store.savePendingLink({ ctUserId: ID, ehEmployeeId: "654", confirmedAt: NOW + 1 });
    await w.person(["unlink", String(ID)]);
    expect((await store.getPendingLink(ID))?.ehEmployeeId).toBe("654");
  });

  it("marked a new hire, still waits for their onboarding pack to be approved", async () => {
    await link();
    const w = world({ "987": { externalId: null } });
    await w.person(["unlink", String(ID)]);
    await store.savePendingLink({ ctUserId: ID, ehEmployeeId: null, confirmedAt: NOW + 1 });
    await w.job(NOW, "approval"); // the daily recheck's job
    expect([w.writes, w.dms]).toEqual([[], []]);
    await store.writeOnboardingState([{ id: 1, userId: ID, status: "completed", isWaitingApproval: false }], 1);
    expect(await w.job(NOW + 1, "approval")).toMatchObject({ ehEmployeeId: "555" });
  });

  it("isn't counted as waiting once they're archived, or left out by the field map, and is again when that ends", async () => {
    await link();
    const w = world();
    await w.person(["unlink", String(ID)]);
    expect(await store.listHeldLinks()).toEqual([ID]);
    const user = w.users[0]!;
    w.users[0] = null as never;
    await w.job(NOW, "approval");
    expect(await store.listArchived()).toEqual([ID]);
    w.users[0] = { ...user, customFields: [...user.customFields, { customFieldId: 999, name: "Employee Status", type: "dropdown", value: [{ id: 1, value: "Volunteer" }] } as never] };
    w.sync.fieldMap = { ...fieldMap, rules: { ...fieldMap.rules, exclude: [{ customFieldId: 999, values: ["Volunteer"] }] } };
    await w.job(NOW + 1, "approval");
    expect(await entry()).toMatchObject({ state: "left_out" });
    w.users[0] = user;
    await w.job(NOW + 2, "approval");
    expect(await entry()).toMatchObject({ state: "waiting_on_admin", reasons: [expect.stringContaining("unlinked from EH employee 987")] });
    expect(w.writes).toEqual([]);
  });

  it("stops if the sync starts changing their address while it's asking", async () => {
    await link();
    const w = world();
    await store.setMarker(`address_write:${ID}`, 0);
    let asked: Promise<void> | undefined;
    const done = await w.person(["unlink", String(ID)], [() => ((asked = store.setMarker(`address_write:${ID}`, NOW)), true)]);
    await asked;
    expect(done).toBe(false);
    expect(await store.unlinkedFrom(ID)).toBeNull();
  });

  it("says so for someone with no link", async () => {
    const w = world();
    expect(await w.person(["unlink", String(ID)])).toBe(false);
    expect(w.text()).toContain("isn't linked to anyone in EH");
  });
});

describe("leaving one person out", () => {
  it("stops everything for them and counts them as left out, not waiting, until they're included again", async () => {
    await link({ jobTitle: "Before" });
    const w = world();
    expect(await w.person(["leave-out", String(ID)])).toBe(true);
    expect(await w.job(NOW)).toMatchObject({ status: "skipped" });
    expect([w.writes, w.channel, w.dms]).toEqual([[], [], []]);
    expect(await entry()).toMatchObject({ state: "left_out", reasons: ["chosen one by one"] });
    expect(leftOutLabel((await entry())!.reasons[0]!)).toBe("chosen one by one");

    expect(await w.person(["include", String(ID)])).toBe(true);
    expect(await sweep()).toEqual([{ reason: "profile_update", ctUserId: ID, eventTimestamp: NOW }]);
    expect(await sweep()).toEqual([]);
    expect(await w.job(NOW + 1)).toMatchObject({ status: "synced" });
    expect(w.writes.map((x) => Object.keys(x.payload))).toEqual([["jobTitle"]]);
    expect(await entry()).toMatchObject({ state: "ready" });
  });

  it("isn't counted as waiting on the Link list, held, or to follow up, and no pass runs them", async () => {
    const w = world();
    await store.savePendingLink({ ctUserId: ID, ehEmployeeId: "987", confirmedAt: 5 });
    await exec(releaseLinkingSql(1));
    await w.person(["leave-out", String(ID)]);
    expect(await store.countLinkList()).toEqual({ pending: 0, awaitingApproval: 0, awaitingStart: 0, awaitingRelease: 0 });
    expect(await sweep()).toEqual([]);
    expect((await buildHealth(env)).ops).toMatchObject({ pendingLinks: 0, leftOut: 1 });
    for (const lastOutcome of ["existing_match", "follow_up"] as const) {
      await store.saveEmployeeLink({ ctUserId: ID, ehEmployeeId: "987", lastSyncedTs: 1, lastPayloadHash: null, lastOutcome });
      const jobs: SyncJob[] = [];
      const result = await runRecheck({
        eh: w.sync.eh,
        ct: { ...w.sync.ct, listUsers: async () => ({ outcome: "ok", data: [] }) } as never,
        store,
        adminChannelId: "chan",
        enqueue: async (j) => void jobs.push(...j),
      });
      expect([jobs, result.checked]).toEqual([[], 0]);
      expect((await buildHealth(env)).ops).toMatchObject({ held: 0, waitingAdmin: 0, leftOut: 1 });
    }
    expect(w.channel).toEqual([]);
  });

  it("lists everyone left out, by the field map too, and who is unlinked", async () => {
    await link();
    const w = world();
    const volunteer = { ...structuredClone(w.users[0]!), userId: 77, firstName: "Vera", lastName: "Lunt" };
    const status = { customFieldId: 999, name: "Employee Status", type: "dropdown", value: [{ id: 1, value: "Volunteer" }] };
    volunteer.customFields = [...volunteer.customFields, status as never];
    w.users.push(volunteer, { ...volunteer, userId: 78, firstName: "Omar", lastName: "Haddad", customFields: [] });
    await w.person(["leave-out", "Haddad"]);
    await w.person(["unlink", String(ID)]);
    w.out.length = 0;
    const map = { ...fieldMap, rules: { ...fieldMap.rules, exclude: [{ customFieldId: 999, values: ["Volunteer"] }] } };
    await runPerson([], { users: async () => w.users, query: all, execute: exec, ehEmployee: async () => null, confirm: async () => false, print: (l) => w.out.push(l), now: () => NOW, fieldMap: map });
    expect(w.text()).toMatch(/Omar Haddad \(78\)\s+chosen one by one/);
    expect(w.text()).toMatch(/Vera Lunt \(77\)\s+Employee Status: Volunteer/);
    expect(w.text()).toMatch(new RegExp(`\\(${ID}\\)\\s+was linked to EH employee 987`));
  });

  it("asks for an ID when a name fits several people, and explains itself when it can't tell what's wanted", async () => {
    const w = world();
    w.users.push({ ...w.users[0]!, userId: 78 });
    expect(await w.person(["leave-out", w.users[0]!.lastName!])).toBe(false);
    expect(w.text()).toContain("2 people match");
    for (const args of [["leave-out"], ["toString", "1"], ["remove", "1"]]) expect(await w.person(args)).toBe(false);
    expect(w.text()).toContain("Usage:");
    expect(await all("SELECT * FROM not_included")).toEqual([]);
  });
});

describe("a bank account or address left part-filled", () => {
  const tell = (w: ReturnType<typeof world>, now: number) => postPartFilled({ ct: w.sync.ct, store, adminChannelId: "chan", now: () => now });

  it("is told to the admin once, after a day, however many edits leave it part-filled", async () => {
    const w = world();
    await notePartFilled(store, ID, true, NOW);
    await tell(w, NOW + PART_FILLED_WAIT_MS - 1);
    expect(w.channel).toEqual([]);
    await notePartFilled(store, ID, true, NOW + 5);
    await tell(w, NOW + PART_FILLED_WAIT_MS);
    await notePartFilled(store, ID, true, NOW + PART_FILLED_WAIT_MS + 1);
    await tell(w, NOW + 3 * PART_FILLED_WAIT_MS);
    expect(w.channel).toHaveLength(1);
    expect(w.channel[0]).toContain("still isn't filled in, so it hasn't been sent");
  });

  it("isn't told of once it's filled in, or for someone left out", async () => {
    const w = world();
    await notePartFilled(store, ID, true, NOW - 2 * PART_FILLED_WAIT_MS);
    await w.person(["leave-out", String(ID)]);
    await tell(w, NOW + 2 * PART_FILLED_WAIT_MS);
    await w.person(["include", String(ID)]);
    // The wait starts again: their job hasn't run yet, and they may have filled it in meanwhile.
    await tell(w, NOW + 1);
    expect(w.channel).toEqual([]);
    await notePartFilled(store, ID, false, NOW + 9);
    await tell(w, NOW + 2 * PART_FILLED_WAIT_MS);
    expect(w.channel).toEqual([]);
  });
});
