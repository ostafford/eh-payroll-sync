import { describe, it, expect, vi } from "vitest";
import type { ConnecteamUser } from "../src/connecteam/types.js";
import type { LinkStageData } from "../scripts/lib/link-input.js";
import type { LinkScreen } from "../scripts/lib/link-screen.js";
import { runLinkStage, stepTimes, type LinkStageDeps } from "../scripts/lib/link-stage.js";
import { applyFieldMap } from "../src/mapping/apply.js";
import type { FieldMap } from "../src/mapping/schema.js";
import { changedUnits, newUnits, takeBaseline } from "../src/sync/baseline.js";
import type { Baseline } from "../src/sync/gateway.js";
import type { LinkList } from "../src/sync/linking.js";
import demoFieldMap from "./fixtures/demo-field-map.json" with { type: "json" };

const ctUser = (userId: number, firstName: string, lastName: string, email: string): ConnecteamUser => ({
  userId,
  firstName,
  lastName,
  email,
  customFields: [],
});
const ehEmployee = (id: number, firstName: string, surname: string, emailAddress: string) => ({
  id,
  firstName,
  surname,
  emailAddress,
  externalId: null,
  status: "Active",
});
/** Jack matches by email; Mia's EH name differs, so she's to review; Omar is a new hire. */
const data = (over: Partial<LinkStageData> = {}): LinkStageData => ({
  ctUsers: [
    ctUser(100, "Jack", "Mitchell", "jack@example.com"),
    ctUser(101, "Mia", "Chen", "mia@example.com"),
    ctUser(102, "Omar", "Haddad", "omar@example.com"),
  ],
  ehEmployees: [ehEmployee(40213, "Jack", "Mitchell", "jack@example.com"), ehEmployee(40377, "Mia", "Chen-Wong", "mia@example.com")],
  assignments: [],
  employeeMap: [],
  pendingLinks: [],
  heldDetails: [],
  payrollIdFrom: "userId",
  // Finished once already, so Omar joined since: test/link-stage-answers.test.ts has a first run.
  listDone: true,
  ...over,
});

/** A stage whose screen presses `keys` (single characters, or "<name>"), then confirms. */
function stage(keys: string[], over: Partial<LinkStageDeps> = {}) {
  const out: string[] = [];
  const execute = vi.fn(async (_sql: string) => {});
  const deps: LinkStageDeps = {
    load: async () => data(),
    drive: async (screen: LinkScreen) => {
      for (const k of [...keys, "c", "y"]) {
        const name = /^<(.+)>$/.exec(k)?.[1];
        const done = screen.press(name ? undefined : k, { name: name ?? k });
        if (done) return done;
      }
      return "cancel";
    },
    execute,
    executeInBackground: async () => {},
    readLinking: async () => ({ state: "released", startedAt: 1, people: [] }),
    confirm: async () => false,
    print: (line) => out.push(line),
    now: () => 1762790400000,
    ...over,
  };
  return { run: () => runLinkStage(deps), execute, out };
}

/** Linking released, with these pairs on the saved list; null is someone marked as a new hire. */
const released =
  (...ids: Array<number | null>) =>
  async (): Promise<LinkList> => ({
    state: "released",
    startedAt: 1,
    people: ids.map((id) => ({
      ctUserId: id ?? 900,
      pending: { ehEmployeeId: id === null ? null : "1", queued: false },
      record: null,
      approved: false,
      archived: false,
      inTrial: false,
      trialOutcome: null,
    })),
  });

/**
 * Releases the Can't-link alert claims of Jack's and Mia's pairs (#227), and
 * clears their queued marker so the sweep retries them if already approved (#229).
 */
const RELEASE_100_101 =
  "UPDATE sync_meta SET num = 0, updated_at = 1762790400000 WHERE num > 0 AND key GLOB 'notice:link_blocked:*' " +
  "AND substr(key, 21, instr(substr(key, 21), ':') - 1) IN ('100', '101');\n" +
  "UPDATE pending_link SET queued_at = NULL WHERE queued_at IS NOT NULL AND ct_user_id IN (100, 101);";

describe("runLinkStage", () => {
  it("doesn't save a change to someone the sync linked while the screen was open, and says it never reached payroll (#312)", async () => {
    const s = stage(["<return>"], { readSynced: async () => [101, 555] });
    await s.run();
    expect(s.execute.mock.calls[0]![0]).toContain("(100, '40213'");
    expect(s.execute.mock.calls[0]![0]).not.toContain("(101, '40377'");
    expect(s.out.join("\n")).toMatch(/nothing you changed for them here was saved or sent to payroll:\n {2}Mia Chen \(101\)\n/);
  });

  it("doesn't ask about someone the admin left out of the sync (#312)", async () => {
    let shown = "";
    const s = stage([], {
      load: async () => data({ notIncluded: [101] }),
      drive: async (screen) => ((shown = screen.table({ columns: 160, color: false }).join("\n")), "cancel"),
    });
    await s.run();
    expect(shown).toContain("Jack Mitchell");
    expect(shown).not.toContain("Mia Chen");
  });

  it("writes exactly the links the admin confirmed: the email match and the one they chose", async () => {
    const s = stage(["<return>"]);
    await s.run();
    expect(s.execute).toHaveBeenCalledTimes(1);
    expect(s.execute).toHaveBeenCalledWith(
      "INSERT INTO pending_link (ct_user_id, eh_employee_id, confirmed_at) VALUES " +
        "(100, '40213', 1762790400000), (101, '40377', 1762790400000) " +
        "ON CONFLICT(ct_user_id) DO UPDATE SET eh_employee_id = excluded.eh_employee_id, confirmed_at = excluded.confirmed_at;\n" +
        RELEASE_100_101,
    );
  });

  it.each([
    { from: "userId" as const, says: "Matching on: Connecteam User ID → EH External ID" },
    {
      from: { customFieldId: 77, name: "Old payroll number" },
      says: 'Matching on: "Old payroll number" → EH External ID (User ID if blank)',
    },
    { from: { customFieldId: 77 }, says: "Matching on: Connecteam field 77 → EH External ID (User ID if blank)" },
  ])("names the match in use in the header, on screen and in the printed list: $says (#259)", async ({ from, says }) => {
    let screenLines: string[] = [];
    let table: string[] = [];
    const s = stage([], {
      load: async () => data({ payrollIdFrom: from }),
      drive: async (screen) => {
        screenLines = screen.render({ columns: 160, rows: 30, color: false });
        table = screen.table({ columns: 160, color: false });
        return "cancel";
      },
    });
    await s.run();
    expect(screenLines.slice(0, 3).map((l) => l.trim())).toContain(says);
    expect(table[0]).toBe(says);
  });

  it("writes nothing when the admin cancels", async () => {
    const s = stage([], { drive: async () => "cancel" });
    await expect(s.run()).resolves.toBe("cancelled");
    expect(s.execute).not.toHaveBeenCalled();
    expect(s.out.join("\n")).toContain("Nothing saved");
    expect(s.out.join("\n")).not.toContain("link within a few minutes");
  });

  it("changes nothing on the Link list on a re-run that changes nothing, but lets each pair's Can't-link alert post again (#227)", async () => {
    const saved = [
      { ctUserId: 100, ehEmployeeId: "40213" },
      { ctUserId: 101, ehEmployeeId: "40377" },
    ];
    const s = stage([], { load: async () => data({ pendingLinks: saved }), readLinking: released(100, 101) });
    await expect(s.run()).resolves.toBe("unchanged");
    expect(s.execute).toHaveBeenCalledTimes(1);
    expect(s.execute).toHaveBeenCalledWith(RELEASE_100_101);
    expect(s.out.join("\n")).toContain("No changes to the Link list");
    // A re-run is when the reminder of when people sync is wanted.
    expect(s.out.join("\n")).toContain("2 confirmed pairs link within a few minutes, approved or not.");
  });

  it("writes 'New hire, not this person' for a Held employee as a row with no EH id", async () => {
    const held = data({
      employeeMap: [{ ctUserId: 101, ehEmployeeId: null, lastOutcome: "existing_match", externalId: null }],
      heldDetails: [{ ctUserId: 101, detail: "existing_match: EH 40377 (email)" }],
    });
    // Mia's choices: 1) EH 40377, 2) New hire, not this person.
    const s = stage(["2"], { load: async () => held });
    await s.run();
    expect(s.execute.mock.calls[0]![0]).toContain("(101, NULL, 1762790400000)");
  });

  it("ends by saying what was saved and when people sync: confirmed pairs in minutes, new hires on approval (#258)", async () => {
    // Links Mia, then takes Omar's saved "new hire" off the list (row 3, in Everyone).
    const s = stage(["<return>", "<tab>", "<down>", "x"], {
      load: async () => data({ pendingLinks: [{ ctUserId: 102, ehEmployeeId: null }] }),
      readLinking: released(100, 101, null),
    });
    await expect(s.run()).resolves.toBe("saved");
    const out = s.out.join("\n");
    expect(out).toContain("Saved: 2 links added or changed, 1 taken off the Link list.");
    expect(out).toContain("2 confirmed pairs link within a few minutes, approved or not.");
    expect(out).toContain("People marked as a new hire sync when their onboarding pack is approved, or if Held, at the next daily recheck.");
  });

  describe("before the first deploy (ADR-0012)", () => {
    const nobodyInEh = async () => data({ ehEmployees: [] });

    it("asks before going live with an empty Link list, and stops on a no", async () => {
      const confirm = vi.fn(async () => false);
      const s = stage([], { load: nobodyInEh, beforeDeploy: { confirm } });
      await expect(s.run()).resolves.toBe("unconfirmed");
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("created as a new employee in Employment Hero"));
      expect(s.out.join("\n")).toContain("nothing is live yet");
    });

    it("carries on with an empty Link list once the admin confirms nobody is already in EH", async () => {
      const s = stage([], { load: nobodyInEh, beforeDeploy: { confirm: async () => true } });
      await expect(s.run()).resolves.toBe("unchanged");
      // No pair, so no Can't-link alert to release either.
      expect(s.execute).not.toHaveBeenCalled();
    });

    it("doesn't ask once someone is on the Link list", async () => {
      const confirm = vi.fn(async () => false);
      const s = stage(["<return>"], { beforeDeploy: { confirm } });
      await expect(s.run()).resolves.toBe("saved");
      expect(confirm).not.toHaveBeenCalled();
    });

    it("counts what the save leaves on the list: taking the only row off asks", async () => {
      // Jack's saved "new hire" is row 1 in Everyone.
      const confirm = vi.fn(async () => false);
      const s = stage(["<tab>", "x"], {
        load: async () => data({ ehEmployees: [], pendingLinks: [{ ctUserId: 100, ehEmployeeId: null }] }),
        beforeDeploy: { confirm },
      });
      await expect(s.run()).resolves.toBe("unconfirmed");
      expect(confirm).toHaveBeenCalled();
    });

    it("never asks on a cancel: nothing was decided", async () => {
      const confirm = vi.fn(async () => true);
      const s = stage([], { drive: async () => "cancel", beforeDeploy: { confirm } });
      await expect(s.run()).resolves.toBe("cancelled");
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  it("in a rehearsal, shows what it would save and runs nothing", async () => {
    const s = stage(["<return>"], { rehearsal: true });
    await expect(s.run()).resolves.toBe("rehearsed");
    expect(s.execute).not.toHaveBeenCalled();
    const out = s.out.join("\n");
    expect(out).toContain("Rehearsal: nothing written. It would save 2 links added or changed, and let Can't-link alerts for 2 pairs post again and the sweep retry them.");
    expect(out).toContain("INSERT INTO pending_link");
    expect(out).toContain(RELEASE_100_101);
    expect(out).not.toContain("Saved");
  });

  it("in a rehearsal with nothing changed, shows the Can't-link claims it would release and runs nothing (#227)", async () => {
    const saved = [
      { ctUserId: 100, ehEmployeeId: "40213" },
      { ctUserId: 101, ehEmployeeId: "40377" },
    ];
    const s = stage([], { rehearsal: true, load: async () => data({ pendingLinks: saved }) });
    await expect(s.run()).resolves.toBe("rehearsed");
    expect(s.execute).not.toHaveBeenCalled();
    const out = s.out.join("\n");
    expect(out).toContain("No changes to the Link list.");
    expect(out).toContain("Rehearsal: nothing written. It would let Can't-link alerts for 2 pairs post again and the sweep retry them.");
    expect(out).toContain(RELEASE_100_101);
  });
});

describe("the Baseline, taken when a pair is confirmed (#230)", () => {
  const KEY = "k-one";
  const fieldMap = demoFieldMap as unknown as FieldMap;
  /** Connecteam users whose pack maps a legal first name and surname. */
  const withNames = (u: ConnecteamUser): ConnecteamUser => ({
    ...u,
    customFields: [
      { customFieldId: 42920713, value: u.firstName, type: "str", name: "Legal First Name" },
      { customFieldId: 42920714, value: u.lastName, type: "str", name: "Legal Surname" },
    ],
  });
  const named = () => data({ ctUsers: data().ctUsers.map(withNames) });

  /** The Baseline written for one person, read back out of the stage's SQL. */
  function storedBaseline(sql: string, ctUserId: number): Baseline | null {
    const row = new RegExp(`\\(${ctUserId}, [^,]+, \\d+, (NULL|'((?:[^']|'')*)')\\)`).exec(sql);
    if (!row) throw new Error(`no row for ${ctUserId}`);
    return row[1] === "NULL" ? null : (JSON.parse(row[2]!.replace(/''/g, "'")) as Baseline);
  }
  /** What the link would send against it, with the pack unchanged since (ADR-0009: new units aren't sent). */
  async function sentAtLinkUnchanged(stored: Baseline, user: ConnecteamUser): Promise<string[]> {
    const mapped = applyFieldMap(user, fieldMap);
    const now = await takeBaseline(mapped.payload, fieldMap, KEY, mapped.issues.map((i) => i.ehField));
    const fresh = new Set(newUnits(stored, now));
    return changedUnits(stored, now).filter((u) => !fresh.has(u)).sort();
  }

  it("compares details only where they differ, and stores a Baseline that sends just the ones picked Use Connecteam's in the Edit pop-up", async () => {
    // Enter links Mia (her EH surname is "Chen-Wong"), and her Edit pop-up opens: ↓ Enter picks Use Connecteam's.
    const s = stage(["<return>", "<down>", "<return>", "<escape>"], { load: async () => named(), baseline: { secret: KEY, fieldMap } });
    await s.run();
    const sql = s.execute.mock.calls[0]![0];
    const [jack, mia] = named().ctUsers;
    expect(await sentAtLinkUnchanged(storedBaseline(sql, 100)!, jack!)).toEqual([]);
    expect(await sentAtLinkUnchanged(storedBaseline(sql, 101)!, mia!)).toEqual(["surname"]);
  });

  it("compares a super fund EH's bulk list leaves out against the fund list read for it (#236)", async () => {
    // Jack's pack maps an APRA fund; EH's bulk record for him shows none.
    const withFund = (u: ConnecteamUser): ConnecteamUser => ({
      ...withNames(u),
      customFields: [
        ...withNames(u).customFields,
        { customFieldId: 42920803, value: "00000000000001", type: "str", name: "Super Fund USI" },
        { customFieldId: 42920782, value: "Sample Super Fund", type: "str", name: "Super Fund Name" },
        { customFieldId: 42920804, value: "100000001", type: "str", name: "Member Number" },
      ],
    });
    const jack = withFund(data().ctUsers[0]!);
    // A real bulk record carries every super field, blank when its only fund has no USI.
    const noFundInList = { superFund1_FundName: null, superFund1_ProductCode: null, superFund1_MemberNumber: null, superFund1_AllocatedPercentage: null };
    const sameFund = { id: 1, employeeId: 40213, name: "Sample Super Fund", memberNumber: "100000001", allocatedPercentage: 100, fixedAmount: null, isEmployerNominatedFund: false };
    const jackStatus = async (over: Partial<LinkStageData>) => {
      let table = "";
      const s = stage([], {
        load: async () => data({ ...named(), ctUsers: [jack], ehEmployees: [{ ...data().ehEmployees[0]!, ...noFundInList }], ...over }),
        drive: async (screen) => ((table = screen.table({ columns: 200, color: false }).join("\n")), "cancel"),
        baseline: { secret: KEY, fieldMap },
      });
      await s.run();
      return table.split("\n").find((l) => l.includes("Mitchell")) ?? "";
    };
    expect(await jackStatus({})).toContain("1 detail differs");
    const read = (productCode: string | null) => ({ ehSuperFunds: [{ ehEmployeeId: "40213", funds: [{ ...sameFund, superProduct: { productCode } }] }] });
    expect(await jackStatus(read("00000000000001"))).not.toContain("differ");
    // EH's fund has no USI: still one detail (the USI), now a real difference.
    expect(await jackStatus(read(null))).toContain("1 detail differs");
    expect(await jackStatus({ ehSuperFunds: [{ ehEmployeeId: "40213", funds: null }] })).not.toContain("differ");
  });

  it("keeps EH's for every detail the admin doesn't pick", async () => {
    const s = stage(["<return>", "<escape>"], { load: async () => named(), baseline: { secret: KEY, fieldMap } });
    await s.run();
    const mia = named().ctUsers[1]!;
    expect(await sentAtLinkUnchanged(storedBaseline(s.execute.mock.calls[0]![0], 101)!, mia)).toEqual([]);
  });

  it("keeps a stored Baseline on a re-run, and takes it again only once the admin picks in that pair's Edit pop-up", async () => {
    const load = async () => data({ ...named(), pendingLinks: [{ ctUserId: 101, ehEmployeeId: "40377", hasBaseline: true, confirmedAt: 1762000000000 }] });
    const kept = stage(["<tab>", "<down>", "e", "<escape>"], { load, baseline: { secret: KEY, fieldMap } });
    await kept.run();
    expect(kept.execute.mock.calls[0]?.[0] ?? "").not.toMatch(/\(101,/);
    // Mia is row 2 in Everyone; ↓ Enter picks Use Connecteam's for her surname.
    const retaken = stage(["<tab>", "<down>", "e", "<down>", "<return>", "<escape>"], { load, baseline: { secret: KEY, fieldMap } });
    await retaken.run();
    expect(await sentAtLinkUnchanged(storedBaseline(retaken.execute.mock.calls[0]![0], 101)!, named().ctUsers[1]!)).toEqual(["surname"]);
  });

  it("gives a pair confirmed before Baselines were stored one on a re-run, and leaves a stored one alone", async () => {
    const s = stage([], {
      load: async () =>
        data({
          ...named(),
          pendingLinks: [
            { ctUserId: 100, ehEmployeeId: "40213", hasBaseline: false },
            { ctUserId: 101, ehEmployeeId: "40377", hasBaseline: true },
            { ctUserId: 102, ehEmployeeId: null, hasBaseline: false },
          ],
        }),
      baseline: { secret: KEY, fieldMap },
    });
    await s.run();
    const sql = s.execute.mock.calls[0]![0];
    expect(storedBaseline(sql, 100)).not.toBeNull();
    expect(sql).not.toMatch(/\(101,/);
    expect(sql).not.toMatch(/\(102,/);
    expect(s.out.join("\n")).toContain("Saved: 1 re-confirmed with a Baseline.");
  });

  it("leaves alone, and doesn't count, a pair saved before Baselines that can't get one: their Connecteam user is gone", async () => {
    const s = stage([], {
      load: async () =>
        data({
          ...named(),
          pendingLinks: [
            { ctUserId: 100, ehEmployeeId: "40213", hasBaseline: false },
            // No longer an active Connecteam user: nothing to take a Baseline from.
            { ctUserId: 999, ehEmployeeId: "40377", hasBaseline: false },
          ],
        }),
      baseline: { secret: KEY, fieldMap },
    });
    await s.run();
    const sql = s.execute.mock.calls[0]![0];
    expect(storedBaseline(sql, 100)).not.toBeNull();
    expect(sql).not.toMatch(/\(999,/);
    expect(s.out.join("\n")).toContain("Saved: 1 re-confirmed with a Baseline.");
  });
});

describe("Link and replace External ID, and the EH Employee ID hint (#226)", () => {
  const KEY = "k-one";
  const fieldMap = demoFieldMap as unknown as FieldMap;
  const withNames = (u: ConnecteamUser): ConnecteamUser => ({
    ...u,
    customFields: [
      { customFieldId: 42920713, value: u.firstName, type: "str", name: "Legal First Name" },
      { customFieldId: 42920714, value: u.lastName, type: "str", name: "Legal Surname" },
    ],
  });
  /** Mia's EH record holds its own EH Employee ID as its External ID: the copied-the-wrong-ID case. */
  const wrongWayRound = () =>
    data({
      ctUsers: data().ctUsers.map(withNames),
      ehEmployees: [
        ehEmployee(40213, "Jack", "Mitchell", "jack@example.com"),
        { ...ehEmployee(40377, "Mia", "Chen-Wong", "mia@example.com"), externalId: "40377" },
      ],
    });
  /** The values written for one person, read back out of the stage's SQL. */
  const rowOf = (sql: string, ctUserId: number) => new RegExp(`\\(${ctUserId}, [^()]*\\)`).exec(sql)?.[0] ?? "";

  it("stores the External ID the admin saw when they chose Replace, compared in memory with the email agreeing", async () => {
    // Enter links Mia and opens her Edit pop-up: ↓ Enter on Replace, y to confirm.
    const s = stage(["<return>", "<down>", "<return>", "y", "<escape>"], { load: async () => wrongWayRound(), baseline: { secret: KEY, fieldMap } });
    await s.run();
    const sql = s.execute.mock.calls[0]![0];
    expect(sql).toContain("external_id_to_replace");
    expect(rowOf(sql, 101)).toMatch(/'40377'\)$/);
    expect(rowOf(sql, 100)).toMatch(/NULL\)$/);
    expect(sql).toContain("external_id_to_replace = excluded.external_id_to_replace");
  });

  it("keeps a saved Replace on a re-run without re-writing the pair", async () => {
    const load = async () =>
      data({ ...wrongWayRound(), pendingLinks: [{ ctUserId: 101, ehEmployeeId: "40377", hasBaseline: true, confirmedAt: 1762000000000, externalIdToReplace: "40377" }] });
    const s = stage([], { load, baseline: { secret: KEY, fieldMap } });
    await s.run();
    expect(s.execute.mock.calls[0]?.[0] ?? "").not.toMatch(/\(101,/);
  });

  it("keeps a confirmed pair's Baseline when the admin only chooses Replace on a re-run, so their saved picks and edits made since stay (#227)", async () => {
    const load = async () =>
      data({ ...wrongWayRound(), pendingLinks: [{ ctUserId: 101, ehEmployeeId: "40377", hasBaseline: true, confirmedAt: 1762000000000 }] });
    // Mia, whose EH External ID differs, is the first row: e opens her Edit pop-up; ↓ Enter on Replace, y to confirm.
    const s = stage(["e", "<down>", "<return>", "y", "<escape>"], { load, baseline: { secret: KEY, fieldMap } });
    await s.run();
    const sql = s.execute.mock.calls[0]![0];
    expect(sql).toContain("UPDATE pending_link SET external_id_to_replace = '40377' WHERE ct_user_id = 101;");
    expect(sql).not.toMatch(/\(101,/);
  });

  it("suggests the EH employee their EH Employee ID hint names, for the admin to confirm", async () => {
    const hinted = data({
      ctUsers: [{ ...ctUser(102, "Omar", "Haddad", "omar@example.com"), customFields: [{ customFieldId: 50000002, value: "40500", type: "str", name: "Employee ID" }] }],
      ehEmployees: [ehEmployee(40500, "O", "Haddad", "o.h@example.net")],
      ehEmployeeIdHint: { customFieldId: 50000002 },
    });
    const s = stage(["<return>"], { load: async () => hinted });
    await s.run();
    expect(s.execute.mock.calls[0]![0]).toContain("(102, '40500', 1762790400000)");
  });
});

describe("stepTimes (#224)", () => {
  it("prints each load step's elapsed time in seconds, one decimal, in order", () => {
    expect(
      stepTimes([
        ["Connecteam users", 3080],
        ["EH employees", 4000],
        ["records", 4249],
      ]),
    ).toBe("Connecteam users 3.1 s · EH employees 4.0 s · records 4.2 s");
  });
});

describe("people left undecided (#264)", () => {
  const AT = 1762790400000;
  const row = (decision: string, id: number) =>
    `INSERT INTO unlinked_user (ct_user_id, decision, saved_at) SELECT value, '${decision}', ${AT} FROM json_each('[${id}]') WHERE true ` +
    "ON CONFLICT(ct_user_id) DO UPDATE SET decision = excluded.decision, saved_at = excluded.saved_at;";
  const MARK_MIA = row("undecided", 101);
  const CLEAR_MIA = "DELETE FROM unlinked_user WHERE ct_user_id IN (SELECT value FROM json_each('[101]'));";
  const sqlOf = (s: ReturnType<typeof stage>) => s.execute.mock.calls.map(([sql]) => sql).join("\n");

  it("records them by id, and says they're held rather than created", async () => {
    const s = stage([]);
    await s.run();
    expect(sqlOf(s).split("\n")).toContain(MARK_MIA);
    expect(s.out.join("\n")).toMatch(/1 person was left undecided.*held.*not created/);
    for (const name of ["Mia", "Chen", "mia@example.com"]) expect(sqlOf(s) + s.out.join("\n")).not.toContain(name);
  });

  it("marks them before their old link comes off the list, and clears a mark only after the decision is saved", async () => {
    // Mia's saved link points at someone gone from EH; Omar, left undecided before, is now a new hire.
    const s = stage(["<down>", "<return>"], {
      load: async () => data({ pendingLinks: [{ ctUserId: 101, ehEmployeeId: "99" }], undecided: [102] }),
    });
    await s.run();
    const lines = sqlOf(s).split("\n");
    const at = (part: string) => lines.findIndex((l) => l.includes(part));
    expect(at("INSERT INTO unlinked_user")).toBeGreaterThanOrEqual(0);
    expect(at("INSERT INTO unlinked_user")).toBeLessThan(at("DELETE FROM pending_link"));
    expect(at("INSERT INTO pending_link")).toBeLessThan(at("DELETE FROM unlinked_user"));
    expect(lines[at("DELETE FROM unlinked_user")]).toContain("[102]");
  });

  it("doesn't say someone taken off the list syncs as a new hire when they're held instead", async () => {
    const s = stage([], { load: async () => data({ pendingLinks: [{ ctUserId: 101, ehEmployeeId: "99" }] }) });
    await s.run();
    expect(s.out.join("\n")).not.toContain("syncs as a new hire");
  });

  it.each([
    ["linking them", ["1"]],
    ["marking them a new hire", ["2"]],
  ])("%s on a later run clears the mark", async (_what, keys) => {
    const s = stage(keys, { load: async () => data({ undecided: [101] }) });
    await s.run();
    expect(sqlOf(s).split("\n")).toContain(CLEAR_MIA);
    expect(sqlOf(s)).not.toContain("INSERT INTO unlinked_user");
    expect(s.out.join("\n")).not.toContain("left undecided");
  });

  it("remembers \"don't link\", so a later save with nothing touched doesn't hold them", async () => {
    const first = stage(["x"]);
    await first.run();
    expect(sqlOf(first).split("\n").at(-1)).toBe(row("dont_link", 101));
    expect(first.out.join("\n")).not.toContain("left undecided");

    const again = stage([], { load: async () => data({ dontLink: [101] }) });
    await again.run();
    expect(sqlOf(again)).not.toContain("unlinked_user");
    expect(again.out.join("\n")).not.toContain("left undecided");
  });

  it("holds someone approved while their pair waited, by having the sweep see that approval again", async () => {
    const s = stage([], { load: async () => data({ pendingLinks: [{ ctUserId: 101, ehEmployeeId: "99" }] }) });
    await s.run();
    const lines = sqlOf(s).split("\n");
    const sweep = lines.indexOf("DELETE FROM onboarding_state WHERE status = 'completed' AND ct_user_id IN (101);");
    expect(sweep).toBeGreaterThan(lines.indexOf(MARK_MIA));
    expect(sweep).toBeGreaterThan(lines.findIndex((l) => l.startsWith("DELETE FROM pending_link")));
  });

  it.each([
    // The daily recheck runs a Held person, and the sweep one never tried: a second job could create them twice.
    ["Held", "existing_match", false],
    ["never tried", null, false],
    ["stopped by an earlier Correction", "correction", true],
  ])("marking an undecided person a new hire, when %s, has the sweep see their approval again only if nothing else would", async (_what, lastOutcome, again) => {
    const employeeMap = lastOutcome ? [{ ctUserId: 101, ehEmployeeId: null, lastOutcome, externalId: null }] : [];
    const s = stage(["2"], { load: async () => data({ undecided: [101], employeeMap }) });
    await s.run();
    expect(sqlOf(s)).toContain("(101, NULL, ");
    expect(sqlOf(s).includes("DELETE FROM onboarding_state")).toBe(again);
  });

  it("leaves an earlier mark alone while they're still undecided, or aren't on the screen (archived)", async () => {
    const s = stage([], { load: async () => data({ undecided: [101, 900] }) });
    await s.run();
    expect(sqlOf(s)).not.toContain("unlinked_user");
    expect(s.out.join("\n")).toContain("1 person was left undecided");
  });

  it("is saved even when the Link list itself doesn't change", async () => {
    const s = stage([], { load: async () => data({ pendingLinks: [{ ctUserId: 100, ehEmployeeId: "40213" }] }) });
    expect(await s.run()).toBe("unchanged");
    expect(sqlOf(s).split("\n")).toContain(MARK_MIA);
  });

  it("only shows it in a rehearsal", async () => {
    const s = stage([], { rehearsal: true });
    await s.run();
    expect(s.execute).not.toHaveBeenCalled();
    expect(s.out.join("\n")).toContain(MARK_MIA);
  });

  it("before the first deploy, an empty Link list still says who is held, and a no writes nothing", async () => {
    const asked: string[] = [];
    const s = stage([], {
      load: async () => data({ ctUsers: [ctUser(101, "Mia", "Chen", "mia@example.com"), ctUser(102, "Omar", "Haddad", "omar@example.com")] }),
      beforeDeploy: { confirm: async (q) => (asked.push(q), false) },
    });
    expect(await s.run()).toBe("unconfirmed");
    expect(asked[0]).toContain("except 1 person left undecided, who will be held");
    expect(s.execute).not.toHaveBeenCalled();
  });
});
