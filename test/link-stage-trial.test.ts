/**
 * The link stage's trial (#258, ADR-0018): after a save it says what's waiting,
 * and asks before starting the trial or releasing the rest.
 */
import { describe, it, expect, vi } from "vitest";
import type { ConnecteamUser } from "../src/connecteam/types.js";
import type { LinkScreen } from "../scripts/lib/link-screen.js";
import { runLinkStage, type LinkStageDeps } from "../scripts/lib/link-stage.js";
import { releaseLinkingSql, startTrialSql } from "../scripts/lib/link-changes.js";
import type { LinkList, LinkListPerson } from "../src/sync/linking.js";
import type { FieldMap } from "../src/mapping/schema.js";
import demoFieldMap from "./fixtures/demo-field-map.json" with { type: "json" };

const NOW = 1762790400000;
const ehIdOf = (id: number) => String(40000 + id);

const ctUser = (userId: number, over: Partial<ConnecteamUser> = {}): ConnecteamUser => ({
  userId,
  firstName: `Person${userId}`,
  lastName: "Example",
  email: `person${userId}@example.com`,
  customFields: [],
  ...over,
});
const ehEmployee = (userId: number, externalId: string | null = null) => ({
  id: 40000 + userId,
  firstName: `Person${userId}`,
  surname: "Example",
  emailAddress: `person${userId}@example.com`,
  externalId,
  status: "Active",
});
const person = (ctUserId: number, over: Partial<LinkListPerson> = {}): LinkListPerson => ({
  ctUserId,
  pending: { ehEmployeeId: ehIdOf(ctUserId), queued: false },
  record: null,
  approved: false,
  archived: false,
  inTrial: false,
  trialOutcome: null,
  ...over,
});
const linkedRecord = (id: number) => ({ ehEmployeeId: ehIdOf(id), lastOutcome: "ok" as const, externalId: String(id), linkedAt: 5 });
const notStarted = (people: LinkListPerson[]): LinkList => ({ state: "not_started", startedAt: 0, people });
const range = (n: number) => Array.from({ length: n }, (_, i) => 101 + i);

interface Setup {
  linking: LinkList;
  ids: number[];
  yes?: boolean;
  users?: (id: number) => Partial<ConnecteamUser>;
  externalId?: (id: number) => string | null;
  over?: Partial<LinkStageDeps>;
}

/** A stage where everyone in `ids` is on the Link list already, and the admin saves with nothing changed. */
async function rerun({ linking, ids, yes = false, users, externalId, over }: Setup) {
  const out: string[] = [];
  const questions: string[] = [];
  const execute = vi.fn(async (_sql: string) => {});
  const deps: LinkStageDeps = {
    load: async () => ({
      ctUsers: ids.map((id) => ctUser(id, users?.(id))),
      ehEmployees: ids.map((id) => ehEmployee(id, externalId?.(id) ?? null)),
      assignments: [],
      employeeMap: [],
      pendingLinks: ids.map((id) => ({ ctUserId: id, ehEmployeeId: ehIdOf(id) })),
      heldDetails: [],
      payrollIdFrom: "userId",
    }),
    drive: async (_screen: LinkScreen) => "save",
    executeInBackground: async () => {},
    execute,
    readLinking: async () => linking,
    confirm: async (q) => {
      questions.push(q);
      return yes;
    },
    print: (line) => out.push(line),
    now: () => NOW,
    ...over,
  };
  const outcome = await runLinkStage(deps);
  return { outcome, out: out.join("\n"), questions, sql: execute.mock.calls.map((c) => c[0]) };
}

describe("before linking is started", () => {
  const ids = range(8);
  const linking = notStarted(ids.map((id) => person(id)));

  it("names up to 5 trial people, gives the snapshot command for them, and starts only on a yes", async () => {
    const r = await rerun({ ids, linking, yes: true });
    expect(r.out).toContain("8 confirmed pairs are waiting to link");
    for (const id of ids.slice(0, 5)) expect(r.out).toContain(`Person${id} Example -> EH ${ehIdOf(id)}`);
    expect(r.out).not.toContain("Person106");
    expect(r.out).toContain("npm run eh-diff -- snapshot 40101 40102 40103 40104 40105");
    expect(r.questions).toEqual([expect.stringMatching(/^Start the trial/)]);
    expect(r.sql.at(-1)).toBe(startTrialSql([101, 102, 103, 104, 105], NOW));
  });

  it("a no leaves linking not started, and says nobody links until it is", async () => {
    const r = await rerun({ ids, linking });
    expect(r.outcome).toBe("unchanged");
    expect(r.sql.join("\n")).not.toMatch(/linking_started_at|linking_released_at|link_trial/);
    expect(r.out).toContain("Not started: none of them links until you run the link stage again and start it.");
  });

  it("with 5 pairs or fewer, starting releases straight away", async () => {
    const five = range(5);
    const r = await rerun({ ids: five, linking: notStarted(five.map((id) => person(id))), yes: true });
    expect(r.out).toContain("Person105 Example -> EH 40105");
    expect(r.sql.at(-1)).toBe(releaseLinkingSql(NOW));
  });

  it("asks nothing when no pair is waiting: only new hires on the list", async () => {
    const r = await rerun({ ids, linking: notStarted([person(101, { pending: { ehEmployeeId: null, queued: false } })]) });
    expect(r.questions).toEqual([]);
    expect(r.out).toContain("People marked as a new hire sync when their onboarding pack is approved");
  });

  it("leaves out of the trial anyone the sync wouldn't try, archived or excluded, and puts a pair that would block last", async () => {
    // 102 is archived; 103 is left out by the map's rule; EH holds another External ID for 101.
    const fieldMap = {
      ...(demoFieldMap as unknown as FieldMap),
      rules: { ...(demoFieldMap as unknown as FieldMap).rules, exclude: [{ customFieldId: 777, values: ["Contractor"] }] },
    } as FieldMap;
    const r = await rerun({
      ids,
      linking,
      yes: true,
      users: (id) =>
        id === 102 ? { isArchived: true } : id === 103 ? { customFields: [{ customFieldId: 777, value: "Contractor", type: "str", name: "Type" }] } : {},
      externalId: (id) => (id === 101 ? "OTHER-1" : null),
      over: { baseline: { secret: "k-one", fieldMap } },
    });
    expect(r.sql.at(-1)).toBe(startTrialSql([104, 105, 106, 107, 108], NOW));
  });

  it("doesn't start a trial that nobody could be in", async () => {
    const r = await rerun({ ids, linking, yes: true, users: () => ({ isArchived: true }) });
    expect(r.questions).toEqual([]);
    expect(r.out).toContain("none of them can link now");
  });
});

describe("during the trial", () => {
  const ids = range(8);
  const people = ids.map((id) =>
    person(id, {
      inTrial: id <= 105,
      ...(id <= 103 ? { pending: null, record: linkedRecord(id) } : {}),
      ...(id === 104 ? { trialOutcome: "collision" as const } : {}),
    }),
  );
  const linking: LinkList = { state: "trial", startedAt: 1, people };

  it("shows how many linked or couldn't, and a yes releases the rest, a blocked pair or not", async () => {
    const r = await rerun({ ids: ids.slice(3), linking, yes: true });
    expect(r.out).toContain("Trial: 3 linked, 1 couldn't link, 1 still to link.");
    expect(r.out).toContain("3 more confirmed pairs are waiting for the release.");
    expect(r.questions).toEqual([expect.stringMatching(/^Release the rest/)]);
    expect(r.sql.at(-1)).toBe(releaseLinkingSql(NOW));
  });

  it("a no keeps the pause", async () => {
    const r = await rerun({ ids: ids.slice(3), linking });
    expect(r.sql.join("\n")).not.toContain("linking_released_at");
    expect(r.out).toContain("Still paused");
  });
});

it("once released, asks nothing: a pair just saved links without a second trial", async () => {
  const ids = range(8);
  const r = await rerun({ ids, linking: { state: "released", startedAt: 1, people: ids.map((id) => person(id)) } });
  expect(r.questions).toEqual([]);
  expect(r.out).toContain("8 confirmed pairs link within a few minutes, approved or not.");
});

it("before the first deploy, says the pairs link once the sync is live", async () => {
  const ids = range(8);
  const r = await rerun({ ids, linking: notStarted(ids.map((id) => person(id))), yes: true, over: { beforeDeploy: { confirm: async () => true } } });
  expect(r.out).toContain("once the sync is live");
});

it("reads the linking state before anything else, so a database without it stops the stage before a save", async () => {
  const load = vi.fn();
  const linking = { readLinking: async () => Promise.reject(new Error("no such table: link_trial")) };
  await expect(rerun({ ids: [101], linking: notStarted([]), over: { ...linking, load } })).rejects.toThrow("no such table");
  expect(load).not.toHaveBeenCalled();
});

it("a rehearsal reads and starts nothing", async () => {
  const readLinking = vi.fn();
  const r = await rerun({ ids: range(8), linking: notStarted([]), over: { rehearsal: true, readLinking } });
  expect(readLinking).not.toHaveBeenCalled();
  expect(r.questions).toEqual([]);
  expect(r.sql).toEqual([]);
});

it("says the list is saved when only the step after the save fails", async () => {
  const ids = range(8);
  const execute = vi.fn(async (sql: string) => {
    if (sql.includes("link_trial (")) throw new Error("wrangler d1 execute failed");
  });
  const r = await rerun({ ids, linking: notStarted(ids.map((id) => person(id))), yes: true, over: { execute } });
  expect(r.outcome).toBe("unchanged");
  expect(r.out).toContain("The Link list is as you saved it, but the step after it failed");
  expect(r.out).not.toContain("Started:");
});

it("doesn't offer an incomplete bank account as a detail to send: the sync holds it until it's filled in", async () => {
  const bank = (customFieldId: number, value: string) => ({ customFieldId, value, type: "str", name: "Bank" });
  const statusWith = async (fields: ReturnType<typeof bank>[]) => {
    let table = "";
    await rerun({
      ids: [101],
      linking: notStarted([]),
      over: {
        load: async () => ({
          ctUsers: [ctUser(101, { customFields: fields })],
          ehEmployees: [{ ...ehEmployee(101), bankAccount1_AccountName: null, bankAccount1_BSB: null, bankAccount1_AccountNumber: null }],
          assignments: [],
          employeeMap: [],
          pendingLinks: [],
          heldDetails: [],
          payrollIdFrom: "userId" as const,
        }),
        drive: async (screen) => ((table = screen.table({ columns: 200, color: false }).join("\n")), "cancel"),
        baseline: { secret: "k-one", fieldMap: demoFieldMap as unknown as FieldMap },
      },
    });
    return table;
  };
  const [name, bsb, number] = [bank(42921173, "Alex Example"), bank(42923223, "012345"), bank(42921172, "11112222")];
  expect(await statusWith([name, bsb])).not.toContain("differ");
  expect(await statusWith([name, bsb, number])).toContain("1 detail differs");
});

describe("someone who stops being a confirmed pair while waiting (#258)", () => {
  it("has their approval seen again by the sweep if marked a new hire; one only taken off is left alone, and the admin told", async () => {
    const ids = range(3);
    const r = await rerun({
      ids,
      linking: notStarted(ids.map((id) => person(id))),
      over: {
        drive: async (screen) => {
          screen.decisions = () => [
            { ctUserId: 101, onList: true, ehEmployeeId: null },
            { ctUserId: 102, onList: false },
            { ctUserId: 103, onList: true, ehEmployeeId: ehIdOf(103) },
          ];
          return "save";
        },
      },
    });
    expect(r.sql[0]).toContain("DELETE FROM onboarding_state WHERE status = 'completed' AND ct_user_id IN (101);");
    expect(r.out).toContain("Anyone taken off the list whose pack is already approved syncs as a new hire at their next profile edit.");
  });

  it("nothing is swept again when every pair stays one", async () => {
    const ids = range(3);
    const r = await rerun({ ids, linking: notStarted(ids.map((id) => person(id))) });
    expect(r.sql.join("\n")).not.toContain("onboarding_state");
  });
});
