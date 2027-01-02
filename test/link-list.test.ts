import { describe, it, expect } from "vitest";
import {
  buildLinkList,
  type LinkCtUser,
  type LinkEhEmployee,
  type LinkListInput,
} from "../scripts/lib/link-list.js";

const ct = (over: Partial<LinkCtUser> = {}): LinkCtUser => ({
  ctUserId: 100,
  firstName: "Jack",
  lastName: "Mitchell",
  email: "jack@example.com",
  payrollId: "100",
  ...over,
});
const eh = (over: Partial<LinkEhEmployee> = {}): LinkEhEmployee => ({
  id: "9000",
  firstName: "Jack",
  surname: "Mitchell",
  email: "jack@example.com",
  externalId: null,
  status: "Active",
  ...over,
});
const input = (over: Partial<LinkListInput> = {}): LinkListInput => ({
  ctUsers: [],
  ehEmployees: [],
  assignments: [],
  employeeMap: [],
  pendingLinks: [],
  heldCandidates: new Map(),
  ...over,
});

describe("buildLinkList", () => {
  it("matches one Connecteam user to the one EH employee with the same email and name, ignoring email case", () => {
    const { rows } = buildLinkList(
      input({ ctUsers: [ct({ email: "Jack@Example.com" })], ehEmployees: [eh({ id: "40213", email: "jack@EXAMPLE.com" })] }),
    );
    expect(rows).toEqual([
      expect.objectContaining({ ctUserId: 100, kind: "matched", suggestion: "40213" }),
    ]);
  });

  it("makes a Connecteam user with no EH match a new hire", () => {
    const { rows } = buildLinkList(
      input({ ctUsers: [ct()], ehEmployees: [eh({ firstName: "Mia", surname: "Chen", email: "mia@example.com" })] }),
    );
    expect(rows).toEqual([expect.objectContaining({ ctUserId: 100, kind: "newHire", suggestion: null })]);
  });

  it("makes a new hire of someone who only shares a name with an EH employee linked to someone else", () => {
    const { rows } = buildLinkList(
      input({
        ctUsers: [ct({ email: "jack.two@example.com" }), ct({ ctUserId: 555, email: "jack.one@example.com", payrollId: "555" })],
        ehEmployees: [eh({ id: "40213", email: "jack.one@example.com", externalId: "555" })],
        employeeMap: [{ ctUserId: 555, ehEmployeeId: "40213", lastOutcome: "ok" }],
      }),
    );
    expect(rows).toEqual([expect.objectContaining({ ctUserId: 100, kind: "newHire", candidates: [] })]);
  });

  it("never takes blank names as agreeing", () => {
    const blank = { firstName: " ", lastName: "" };
    const nameOnly = buildLinkList(
      input({ ctUsers: [ct({ ...blank, email: null })], ehEmployees: [eh({ id: "40213", firstName: "", surname: " ", email: "x@example.com" })] }),
    );
    expect(nameOnly.rows).toEqual([expect.objectContaining({ kind: "newHire", candidates: [] })]);

    const sameEmail = buildLinkList(input({ ctUsers: [ct(blank)], ehEmployees: [eh({ id: "40213", firstName: "", surname: "" })] }));
    expect(sameEmail.rows).toEqual([
      expect.objectContaining({ kind: "choice", candidates: [{ ehEmployeeId: "40213", reasons: ["nameDiffers"] }] }),
    ]);
  });

  it("counts EH employees no Connecteam user matches, without listing them", () => {
    const list = buildLinkList(
      input({
        ctUsers: [ct(), ct({ ctUserId: 555, firstName: "Mia", lastName: "Chen", email: "mia@example.com", payrollId: "555" })],
        ehEmployees: [
          eh({ id: "40213" }),
          eh({ id: "40377", firstName: "Mia", surname: "Chen", email: "mia@example.com", externalId: "555" }),
          eh({ id: "40400", firstName: "Ana", surname: "Silva", email: "ana@example.com" }),
          eh({ id: "40401", firstName: "Tom", surname: "Ng", email: "tom@example.com" }),
        ],
        employeeMap: [{ ctUserId: 555, ehEmployeeId: "40377", lastOutcome: "ok" }],
      }),
    );
    expect(list.ignoredEhCount).toBe(2);
    expect(list.rows.map((r) => r.ctUserId)).toEqual([100]);
  });

  describe("needs your choice, never auto-proposed", () => {
    it("when the email matches but the name differs", () => {
      const { rows } = buildLinkList(input({ ctUsers: [ct()], ehEmployees: [eh({ id: "40213", firstName: "John" })] }));
      expect(rows).toEqual([
        expect.objectContaining({
          kind: "choice",
          suggestion: null,
          candidates: [{ ehEmployeeId: "40213", reasons: ["nameDiffers"] }],
        }),
      ]);
    });

    it("when the same email is on several EH employees, even with agreeing names", () => {
      const { rows } = buildLinkList(
        input({ ctUsers: [ct()], ehEmployees: [eh({ id: "40213" }), eh({ id: "40377", firstName: "Jackson" })] }),
      );
      expect(rows).toEqual([
        expect.objectContaining({
          kind: "choice",
          candidates: [
            { ehEmployeeId: "40213", reasons: ["sameEmailSeveral"] },
            { ehEmployeeId: "40377", reasons: ["nameDiffers", "sameEmailSeveral"] },
          ],
        }),
      ]);
    });

    it("when the same email is on several Connecteam users", () => {
      const { rows } = buildLinkList(
        input({ ctUsers: [ct(), ct({ ctUserId: 101, payrollId: "101" })], ehEmployees: [eh({ id: "40213" })] }),
      );
      expect(rows.map((r) => [r.ctUserId, r.kind, r.candidates])).toEqual([
        [100, "choice", [{ ehEmployeeId: "40213", reasons: ["sameEmailSeveral"] }]],
        [101, "choice", [{ ehEmployeeId: "40213", reasons: ["sameEmailSeveral"] }]],
      ]);
    });

    it("when only the name matches, including a Connecteam user with no email", () => {
      const { rows } = buildLinkList(
        input({
          ctUsers: [ct(), ct({ ctUserId: 101, payrollId: "101", email: null })],
          ehEmployees: [eh({ id: "40213", firstName: " jack ", email: "jmitchell@old.example.com" })],
        }),
      );
      expect(rows.map((r) => [r.ctUserId, r.kind, r.candidates])).toEqual([
        [100, "choice", [{ ehEmployeeId: "40213", reasons: ["nameOnly"] }]],
        [101, "choice", [{ ehEmployeeId: "40213", reasons: ["nameOnly"] }]],
      ]);
    });

    it("when another EH employee has the same name, beside the email match", () => {
      const sameNameElsewhere = eh({ id: "40377", email: "jmitchell@old.example.com" });
      const nameDiffers = buildLinkList(input({ ctUsers: [ct()], ehEmployees: [eh({ id: "40213", firstName: "John" }), sameNameElsewhere] }));
      expect(nameDiffers.rows[0]).toEqual(
        expect.objectContaining({
          kind: "choice",
          candidates: [
            { ehEmployeeId: "40213", reasons: ["nameDiffers"] },
            { ehEmployeeId: "40377", reasons: ["nameOnly"] },
          ],
        }),
      );
      const bothAgree = buildLinkList(input({ ctUsers: [ct()], ehEmployees: [eh({ id: "40213" }), sameNameElsewhere] }));
      expect(bothAgree.rows[0]).toEqual(
        expect.objectContaining({
          kind: "choice",
          candidates: [
            { ehEmployeeId: "40213", reasons: [] },
            { ehEmployeeId: "40377", reasons: ["nameOnly"] },
          ],
        }),
      );
    });

    it("when the EH employee already has a Payroll ID that is no Connecteam user's (linking would overwrite it)", () => {
      const { rows } = buildLinkList(input({ ctUsers: [ct()], ehEmployees: [eh({ id: "40213", externalId: "EMP042" })] }));
      expect(rows).toEqual([
        expect.objectContaining({
          kind: "choice",
          candidates: [{ ehEmployeeId: "40213", reasons: ["hasPayrollId"], payrollId: "EMP042" }],
        }),
      ]);
    });

    it("when the EH employee is terminated, though email and name agree", () => {
      const { rows } = buildLinkList(input({ ctUsers: [ct()], ehEmployees: [eh({ id: "40213", status: "Terminated" })] }));
      expect(rows).toEqual([
        expect.objectContaining({
          kind: "choice",
          suggestion: null,
          candidates: [{ ehEmployeeId: "40213", reasons: ["terminated"] }],
        }),
      ]);
    });
  });

  it("shows a Held employee with the Pre-create check's candidates and the choice of new hire", () => {
    const { rows } = buildLinkList(
      input({
        ctUsers: [ct({ email: "jack.new@example.com" })],
        ehEmployees: [
          eh({ id: "40213" }),
          eh({ id: "40377", firstName: "Jackson", email: "jm@example.com", status: "Terminated" }),
        ],
        employeeMap: [{ ctUserId: 100, ehEmployeeId: null, lastOutcome: "existing_match" }],
        heldCandidates: new Map([[100, ["40213", "40377"]]]),
      }),
    );
    expect(rows).toEqual([
      expect.objectContaining({
        kind: "held",
        suggestion: null,
        newHireChoice: true,
        candidates: [
          { ehEmployeeId: "40213", reasons: [] },
          { ehEmployeeId: "40377", reasons: ["terminated"] },
        ],
      }),
    ]);
  });

  describe("someone left undecided on an earlier save (#264)", () => {
    const again = (over: Partial<LinkListInput>) => buildLinkList(input({ ctUsers: [ct()], undecided: new Set([100]), ...over })).rows[0];

    it("still needs a decision, with new hire as a choice", () => {
      expect(again({ ehEmployees: [eh({ id: "40213", surname: "Michell" })] })).toMatchObject({
        kind: "choice",
        undecided: true,
        newHireChoice: true,
        candidates: [{ ehEmployeeId: "40213", reasons: ["nameDiffers"] }],
      });
    });

    it("isn't linked by itself when EH now matches them exactly: that link may be someone else's by now", () => {
      expect(again({ ehEmployees: [eh({ id: "40213" })] })).toMatchObject({
        kind: "choice",
        suggestion: null,
        undecided: true,
        candidates: [{ ehEmployeeId: "40213", reasons: [] }],
      });
    });

    it("still needs a decision when nobody in EH matches any more", () => {
      expect(again({})).toMatchObject({ kind: "newHire", undecided: true, newHireChoice: true, candidates: [] });
    });

    it("once Held, shows who the link stage had suggested as well as who the check found, once each", () => {
      const ehEmployees = [eh({ id: "40213", surname: "Michell" }), eh({ id: "40377", firstName: "Jackson", email: "jm@example.com" })];
      const employeeMap = [{ ctUserId: 100, ehEmployeeId: null, lastOutcome: "existing_match" }];
      const ids = (found: string[]) => again({ ehEmployees, employeeMap, heldCandidates: new Map([[100, found]]) })!.candidates.map((c) => c.ehEmployeeId);
      expect(ids([])).toEqual(["40213"]);
      expect(ids(["40377", "40213"])).toEqual(["40377", "40213"]);
    });

    it("has been decided once they're on the Link list, or EH carries their Payroll ID", () => {
      expect(again({ pendingLinks: [{ ctUserId: 100, ehEmployeeId: null }] })).not.toHaveProperty("undecided");
      const own = again({ ehEmployees: [eh({ externalId: "100" })] });
      expect(own).toMatchObject({ kind: "alreadySynced" });
      expect(own).not.toHaveProperty("undecided");
    });
  });

  it("doesn't propose a match again for someone marked \"don't link\" on an earlier save (#264)", () => {
    const { rows } = buildLinkList(input({ ctUsers: [ct()], ehEmployees: [eh({ id: "40213" })], dontLink: new Set([100]) }));
    expect(rows).toEqual([expect.objectContaining({ kind: "choice", suggestion: null, dontLink: true })]);
  });

  it("keeps a Held employee's candidate that is no longer in EH, marked gone", () => {
    const { rows } = buildLinkList(
      input({
        ctUsers: [ct({ email: "jack.new@example.com" })],
        employeeMap: [{ ctUserId: 100, ehEmployeeId: null, lastOutcome: "existing_match" }],
        heldCandidates: new Map([[100, ["40213"]]]),
      }),
    );
    expect(rows).toEqual([
      expect.objectContaining({ kind: "held", candidates: [{ ehEmployeeId: "40213", reasons: ["goneFromEh"] }] }),
    ]);
  });

  it("shows a link saved on an earlier run as on the Link list, so a re-run can keep or change it, held or not", () => {
    const { rows } = buildLinkList(
      input({
        ctUsers: [ct(), ct({ ctUserId: 101, firstName: "Mia", lastName: "Chen", email: "mia@example.com", payrollId: "101" })],
        ehEmployees: [eh({ id: "40213", firstName: "John" })],
        employeeMap: [{ ctUserId: 101, ehEmployeeId: null, lastOutcome: "existing_match" }],
        pendingLinks: [
          { ctUserId: 100, ehEmployeeId: "40213" },
          { ctUserId: 101, ehEmployeeId: null },
        ],
        heldCandidates: new Map([[101, ["40213"]]]),
      }),
    );
    expect(rows.map((r) => [r.ctUserId, r.kind, r.suggestion])).toEqual([
      [100, "onLinkList", "40213"],
      [101, "onLinkList", null],
    ]);
  });

  it("re-checks a saved link whose EH employee now carries this person's own Payroll ID as still fine", () => {
    const { rows } = buildLinkList(
      input({
        ctUsers: [ct({ payrollId: "P-100" })],
        ehEmployees: [eh({ id: "40213", externalId: "P-100" })],
        pendingLinks: [{ ctUserId: 100, ehEmployeeId: "40213" }],
      }),
    );
    expect(rows).toEqual([
      expect.objectContaining({ kind: "onLinkList", suggestion: "40213", candidates: [{ ehEmployeeId: "40213", reasons: [] }] }),
    ]);
  });

  // States as CONTEXT.md "Onboarding pack" defines them, verified live in #7.
  it("gives every row a pack status from Connecteam's status and isWaitingApproval, the furthest along when there are several", () => {
    const users = [100, 101, 102, 103, 104].map((id) =>
      ct({ ctUserId: id, firstName: `F${id}`, email: `u${id}@example.com`, payrollId: String(id) }),
    );
    const { rows } = buildLinkList(
      input({
        ctUsers: users,
        assignments: [
          { userId: 101, status: "in_progress", isWaitingApproval: false },
          { userId: 102, status: "in_progress", isWaitingApproval: true },
          { userId: 103, status: "completed", isWaitingApproval: false },
          { userId: 104, status: "completed", isWaitingApproval: false },
          { userId: 104, status: "in_progress", isWaitingApproval: false },
        ],
      }),
    );
    expect(rows.map((r) => [r.ctUserId, r.pack])).toEqual([
      [100, "notAssigned"],
      [101, "inProgress"],
      [102, "readyForReview"],
      [103, "approvedNotSynced"],
      [104, "approvedNotSynced"],
    ]);
  });

  it("never reads a TFN or date of birth, even when the records carry them", () => {
    const forbidden = ["tfn", "taxFileNumber", "dateOfBirth", "dob"];
    const guard = <T extends object>(o: T): T =>
      new Proxy(o, {
        get(target, key, receiver) {
          if (typeof key === "string" && forbidden.includes(key)) throw new Error(`read ${key}`);
          return Reflect.get(target, key, receiver);
        },
      });
    const list = buildLinkList(
      input({
        ctUsers: [guard({ ...ct(), tfn: "123456782", dateOfBirth: "1990-01-01" })],
        ehEmployees: [guard({ ...eh({ id: "40213" }), taxFileNumber: "123456782", dateOfBirth: "1990-01-01" })],
      }),
    );
    expect(list.rows).toEqual([expect.objectContaining({ kind: "matched", suggestion: "40213" })]);
    expect(JSON.stringify(list)).not.toMatch(/123456782|1990-01-01/);
  });

  it("handles a headcount of thousands, one row per Connecteam user", () => {
    const n = 3000;
    const users = Array.from({ length: n }, (_, i) =>
      ct({ ctUserId: i + 1, firstName: `First${i}`, lastName: `Last${i}`, email: `p${i}@example.com`, payrollId: String(i + 1) }),
    );
    const ehs = Array.from({ length: n }, (_, i) =>
      eh({ id: "50000" + i, firstName: `First${i}`, surname: `Last${i}`, email: i % 2 ? `p${i}@example.com` : `other${i}@example.com` }),
    );
    const { rows, ignoredEhCount } = buildLinkList(input({ ctUsers: users, ehEmployees: ehs }));
    expect(rows).toHaveLength(n);
    expect(rows.filter((r) => r.kind === "matched")).toHaveLength(n / 2);
    expect(rows.filter((r) => r.kind === "choice")).toHaveLength(n / 2);
    expect(ignoredEhCount).toBe(0);
  });

  it("re-checks a saved link's EH employee, so a stale one shows why", () => {
    const users = [100, 101, 102, 103].map((id) =>
      ct({ ctUserId: id, firstName: `F${id}`, email: `u${id}@example.com`, payrollId: String(id) }),
    );
    const { rows } = buildLinkList(
      input({
        ctUsers: [...users, ct({ ctUserId: 555, email: "x@example.com", payrollId: "555" })],
        ehEmployees: [
          eh({ id: "40001", email: "a@example.com" }),
          eh({ id: "40002", email: "b@example.com", status: "Terminated" }),
          eh({ id: "40004", email: "d@example.com" }),
        ],
        employeeMap: [{ ctUserId: 555, ehEmployeeId: "40004", lastOutcome: "ok" }],
        pendingLinks: [
          { ctUserId: 100, ehEmployeeId: "40001" },
          { ctUserId: 101, ehEmployeeId: "40002" },
          { ctUserId: 102, ehEmployeeId: "40003" },
          { ctUserId: 103, ehEmployeeId: "40004" },
        ],
      }),
    );
    expect(rows.map((r) => [r.ctUserId, r.kind, r.suggestion, r.candidates])).toEqual([
      [100, "onLinkList", "40001", [{ ehEmployeeId: "40001", reasons: [] }]],
      [101, "onLinkList", "40002", [{ ehEmployeeId: "40002", reasons: ["terminated"] }]],
      [102, "onLinkList", "40003", [{ ehEmployeeId: "40003", reasons: ["goneFromEh"] }]],
      [103, "onLinkList", "40004", [{ ehEmployeeId: "40004", reasons: ["linkedElsewhere"], linkedTo: 555 }]],
    ]);
  });

  describe("on a live client", () => {
    it("shows as already synced when an EH employee carries this user's Payroll ID, copied from a field or not", () => {
      const { rows } = buildLinkList(
        input({
          ctUsers: [ct(), ct({ ctUserId: 101, firstName: "Mia", lastName: "Chen", email: "mia@example.com", payrollId: "EMP042" })],
          ehEmployees: [
            eh({ id: "40213", externalId: "100" }),
            eh({ id: "40377", firstName: "Mia", surname: "Chen", email: "mia.c@example.com", externalId: "EMP042" }),
          ],
        }),
      );
      expect(rows.map((r) => [r.ctUserId, r.kind, r.suggestion])).toEqual([
        [100, "alreadySynced", "40213"],
        [101, "alreadySynced", "40377"],
      ]);
    });

    it("asks about every Connecteam user given the same Payroll ID, rather than picking one (ADR-0011)", () => {
      const { rows } = buildLinkList(
        input({
          ctUsers: [ct({ payrollId: "EMP042" }), ct({ ctUserId: 101, firstName: "Mia", lastName: "Chen", email: "mia@example.com", payrollId: "EMP042" })],
          ehEmployees: [eh({ id: "40213", externalId: "EMP042" })],
        }),
      );
      expect(rows.map((r) => [r.ctUserId, r.kind, r.candidates])).toEqual([
        [100, "choice", [{ ehEmployeeId: "40213", reasons: ["payrollIdShared"], payrollId: "EMP042" }]],
        [101, "choice", [{ ehEmployeeId: "40213", reasons: ["payrollIdShared"], payrollId: "EMP042" }]],
      ]);
    });

    it("can't link when the EH match carries another Connecteam user's Payroll ID", () => {
      const { rows } = buildLinkList(
        input({
          ctUsers: [ct(), ct({ ctUserId: 555, firstName: "Mia", lastName: "Chen", email: "mia@example.com", payrollId: "555" })],
          ehEmployees: [eh({ id: "40213", externalId: "555" })],
        }),
      );
      expect(rows.find((r) => r.ctUserId === 100)).toEqual(
        expect.objectContaining({ kind: "taken", suggestion: null, candidates: [{ ehEmployeeId: "40213", reasons: ["linkedElsewhere"], linkedTo: 555 }] }),
      );
    });

    it("can't link to an EH employee already in employee_map for a user no longer active, and counts their unmatched record as ignored", () => {
      const list = buildLinkList(
        input({
          ctUsers: [ct()],
          ehEmployees: [
            eh({ id: "40213", externalId: "EMP777" }),
            eh({ id: "40500", firstName: "Ana", surname: "Silva", email: "ana@example.com", externalId: "778" }),
          ],
          employeeMap: [
            { ctUserId: 777, ehEmployeeId: "40213", lastOutcome: "ok" },
            { ctUserId: 778, ehEmployeeId: "40500", lastOutcome: "ok" },
          ],
        }),
      );
      expect(list.rows).toEqual([
        expect.objectContaining({ kind: "taken", candidates: [{ ehEmployeeId: "40213", reasons: ["linkedElsewhere"], linkedTo: 777 }] }),
      ]);
      expect(list.ignoredEhCount).toBe(1);
    });

    it("skips anyone whose employee_map row has an EH id, but still sees their Payroll ID as taken", () => {
      const { rows } = buildLinkList(
        input({
          ctUsers: [ct(), ct({ ctUserId: 555, firstName: "Mia", lastName: "Chen", email: "mia@example.com", payrollId: "555" })],
          ehEmployees: [eh({ id: "40213", externalId: "555" })],
          employeeMap: [{ ctUserId: 555, ehEmployeeId: "40213", lastOutcome: "ok" }],
        }),
      );
      expect(rows.map((r) => [r.ctUserId, r.kind])).toEqual([[100, "taken"]]);
    });
  });

  it("lists who each EH employee already belongs to: an employee_map row, even for a user no longer active, or a Payroll ID one user holds", () => {
    const { ehOwners } = buildLinkList(
      input({
        ctUsers: [
          ct({ ctUserId: 100, payrollId: "P-100" }),
          ct({ ctUserId: 200, firstName: "Ann", email: "a@example.com", payrollId: "P-SHARED" }),
          ct({ ctUserId: 201, firstName: "Ben", email: "b@example.com", payrollId: "P-SHARED" }),
        ],
        ehEmployees: [
          eh({ id: "40001", externalId: "P-100", email: "x1@example.com" }),
          eh({ id: "40002", externalId: null, email: "x2@example.com" }),
          eh({ id: "40003", externalId: "P-SHARED", email: "x3@example.com" }),
          eh({ id: "40004", externalId: "P-NOBODY", email: "x4@example.com" }),
        ],
        employeeMap: [{ ctUserId: 777, ehEmployeeId: "40002", lastOutcome: "ok" }],
      }),
    );
    expect(ehOwners).toEqual(new Map([["40001", 100], ["40002", 777]]));
  });

  describe("a saved link the link step would refuse at approval (preflight's checks, #225)", () => {
    const saved = (over: Partial<LinkListInput> = {}) =>
      buildLinkList(input({ ctUsers: [ct()], pendingLinks: [{ ctUserId: 100, ehEmployeeId: "40213" }], ...over })).rows[0];

    it("says which refusal it hits: their Payroll ID is on another EH employee", () => {
      const row = saved({ ehEmployees: [eh({ id: "40213" }), eh({ id: "40999", firstName: "Jo", email: "jo@example.com", externalId: "100" })] });
      expect(row).toEqual(expect.objectContaining({ kind: "onLinkList", wouldBlock: "payroll-id-elsewhere" }));
    });

    it("says EH holds a different Payroll ID on the saved EH employee", () => {
      expect(saved({ ehEmployees: [eh({ id: "40213", externalId: "40213" })] })).toEqual(
        expect.objectContaining({ wouldBlock: "different-payroll-id" }),
      );
    });

    it("has none for a saved link that goes through: EH's External ID blank or already theirs", () => {
      expect(saved({ ehEmployees: [eh({ id: "40213" })] })).not.toHaveProperty("wouldBlock");
      expect(saved({ ehEmployees: [eh({ id: "40213", externalId: "100 " })] })).not.toHaveProperty("wouldBlock");
    });
  });

  describe("the EH Employee ID hint (#226): suggests, never decides", () => {
    it("makes the EH employee it names a suggestion for the admin to confirm, not a match", () => {
      const { rows } = buildLinkList(
        input({ ctUsers: [ct({ email: "jack.m@example.net", ehEmployeeIdHint: "9000" })], ehEmployees: [eh({ id: "9000", email: "jack@example.com" })] }),
      );
      expect(rows).toEqual([
        expect.objectContaining({ kind: "choice", candidates: [expect.objectContaining({ ehEmployeeId: "9000", reasons: ["hintOnly"] })] }),
      ]);
    });

    it("ranks it just below an email match, above a name-only one", () => {
      const { rows } = buildLinkList(
        input({
          ctUsers: [ct({ ehEmployeeIdHint: "9002" })],
          ehEmployees: [
            eh({ id: "9001", surname: "Mitchell-Ray" }),
            eh({ id: "9003", email: "j.mitchell@example.org" }),
            eh({ id: "9002", firstName: "J", surname: "M", email: "jm@example.org" }),
          ],
        }),
      );
      expect(rows[0]!.candidates.map((c) => c.ehEmployeeId)).toEqual(["9001", "9002", "9003"]);
    });

    it("says it agrees when it names the EH employee already matched, which stays a match", () => {
      const { rows } = buildLinkList(input({ ctUsers: [ct({ ehEmployeeIdHint: "9000" })], ehEmployees: [eh({ id: "9000" })] }));
      expect(rows).toEqual([expect.objectContaining({ kind: "matched", suggestion: "9000", hintAgrees: true })]);
    });

    it("adds a suggestion for a Held employee too, after the ones the Pre-create check found", () => {
      const held = (hint: string) =>
        buildLinkList(
          input({
            ctUsers: [ct({ ehEmployeeIdHint: hint })],
            ehEmployees: [eh({ id: "9001" }), eh({ id: "9002", firstName: "J", surname: "M", email: "jm@example.org" })],
            employeeMap: [{ ctUserId: 100, ehEmployeeId: null, lastOutcome: "existing_match" }],
            heldCandidates: new Map([[100, ["9001"]]]),
          }),
        ).rows[0]!;
      expect(held("9002")).toEqual(
        expect.objectContaining({ kind: "held", candidates: [expect.objectContaining({ ehEmployeeId: "9001" }), expect.objectContaining({ ehEmployeeId: "9002", reasons: ["hintOnly"] })] }),
      );
      // Naming one already found adds nothing.
      expect(held("9001").candidates.map((c) => c.ehEmployeeId)).toEqual(["9001"]);
    });

    it("names nobody when no EH employee has that EH Employee ID", () => {
      const { rows } = buildLinkList(input({ ctUsers: [ct({ email: "x@example.net", ehEmployeeIdHint: "12345" })], ehEmployees: [eh({ id: "9000", email: "j@example.com", firstName: "Jo" })] }));
      expect(rows).toEqual([expect.objectContaining({ kind: "newHire", candidates: [] })]);
    });
  });
});
