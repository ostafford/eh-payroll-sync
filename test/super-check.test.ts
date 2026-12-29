import { describe, it, expect } from "vitest";
import { renderSuperCheck, superCheck, type SuperCheckInput } from "../scripts/lib/super-check.js";
import type { ConnecteamUser } from "../src/mapping/apply.js";
import type { EhSuperFund } from "../src/eh/types.js";
import { cloneUser, fieldMap, userWithoutSuper } from "./support/sync-fakes.js";

const user = (userId: number, over: Record<number, string> = {}): ConnecteamUser => {
  const u = { ...cloneUser(), userId };
  for (const f of u.customFields) if (over[f.customFieldId] !== undefined) f.value = over[f.customFieldId];
  return u;
};

/** The synthetic pack's own fund, as EH returns it. */
const SAME: EhSuperFund = {
  id: 1, employeeId: 1, name: "HOSTPLUS Super", memberNumber: "M123456", allocatedPercentage: 100, fixedAmount: null,
  isEmployerNominatedFund: false, superProduct: { productCode: "HOS 0100 AU" },
};
const OTHER: EhSuperFund = { ...SAME, id: 2, name: "Sample Fund", memberNumber: "555", superProduct: { productCode: "STA0100AU" } };

/** Linked employees 1, 2, … linked to EH employees 101, 102, … */
const check = (users: ConnecteamUser[], funds: Record<string, EhSuperFund[] | null>, over: Partial<SuperCheckInput> = {}) =>
  superCheck({
    linked: users.map((u) => ({ ctUserId: u.userId, ehEmployeeId: String(100 + u.userId) })),
    users,
    fieldMap,
    readFunds: async (id) => funds[id] ?? null,
    ...over,
  });

describe("superCheck (#266)", () => {
  it("lists a Linked employee whose super is in Connecteam while EH holds no fund", async () => {
    expect(await check([user(1)], { "101": [] })).toMatchObject({ noFund: [{ ctUserId: 1, ehEmployeeId: "101" }], differs: [], unchecked: [] });
  });

  it("lists one whose EH fund is another one, separately: EH may have been kept up to date by hand", async () => {
    expect(await check([user(1)], { "101": [OTHER] })).toMatchObject({ noFund: [], differs: [{ ctUserId: 1, ehEmployeeId: "101" }] });
  });

  it("leaves out one whose fund is in EH, whatever the fund's name or USI spacing, or beside another fund", async () => {
    expect(await check([user(1), user(2)], { "101": [SAME], "102": [OTHER, SAME] })).toMatchObject({ checked: 2, noFund: [], differs: [], unchecked: [] });
  });

  it("lists a self-managed fund (an ABN, no USI), which the sync never sends", async () => {
    const smsf = { 42920803: "", 42920804: "" };
    // EH's fund can't be compared with an ABN alone, so it's one to check, never an all-clear.
    expect(await check([user(1, smsf), user(2, smsf)], { "101": [], "102": [OTHER] })).toMatchObject({
      noFund: [{ ctUserId: 1, ehEmployeeId: "101" }],
      differs: [{ ctUserId: 2, ehEmployeeId: "102" }],
    });
  });

  it("doesn't read EH for someone with no super in Connecteam", async () => {
    const read: string[] = [];
    const result = await check([{ ...userWithoutSuper(), userId: 1 }], {}, { readFunds: async (id) => (read.push(id), []) });
    expect(read).toEqual([]);
    expect(result).toMatchObject({ noFund: [], differs: [], unchecked: [] });
  });

  it("lists who it couldn't check, rather than passing them", async () => {
    const result = await check([user(1)], { "101": null }, {
      linked: [{ ctUserId: 1, ehEmployeeId: "101" }, { ctUserId: 9, ehEmployeeId: "109" }],
    });
    expect(result.unchecked).toEqual([{ ctUserId: 1, ehEmployeeId: "101" }, { ctUserId: 9, ehEmployeeId: "109" }]);
  });

  it("prints ids only: never a name, a fund or a member number (ADR-0001)", async () => {
    const text = renderSuperCheck(await check([user(1), user(2), user(3)], { "101": [], "102": [OTHER], "103": null }));
    expect(text).toContain("Connecteam user 1, EH employee 101");
    expect(text).toContain("Connecteam user 2, EH employee 102");
    expect(text).toContain("Connecteam user 3, EH employee 103");
    for (const value of ["Sam", "Rivera", "HOS", "Hostplus", "M123456", "Sample Fund", "STA0100AU", "555"]) expect(text).not.toContain(value);
  });

  it("says so when nobody is affected", async () => {
    expect(renderSuperCheck(await check([user(1)], { "101": [SAME] }))).toContain("Nobody to look at");
  });
});
