import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { checkLeaveSetup } from "../scripts/lib/leave-check.js";
import type { LeaveConnecteamClient, PolicyType } from "../src/leave/connecteam.js";
import type { LeaveCategory, LeaveEhClient } from "../src/leave/eh.js";
import { failed, type Result } from "../src/leave/http.js";

const ok = async <T>(data: T): Promise<Result<T>> => ({ outcome: "ok", data });
const policy = (id: string, over = {}) => ({ id, name: id, unit: "hours", accrualType: "fixed", ...over });
const TYPES: PolicyType[] = [
  { id: "type-annual", name: "Annual Leave", policies: [policy("policy-full-time"), policy("policy-part-time")] },
  { id: "type-personal", name: "Sick Leave", policies: [policy("policy-personal")] },
];
const CATEGORIES: LeaveCategory[] = [
  { id: 701, name: "Annual Leave", unit: "Hours", untracked: false },
  { id: 704, name: "Personal Leave", unit: "Hours", untracked: false },
];
const FILE = readFileSync("test/fixtures/leave-types.json", "utf8");

function check(over: { types?: PolicyType[]; categories?: LeaveCategory[]; file?: string; eh?: object; ct?: object } = {}) {
  const ct = { listPolicyTypes: () => ok(over.types ?? TYPES), ...over.ct } as unknown as LeaveConnecteamClient;
  const eh = {
    anyEmployeeId: () => ok(501),
    listCategories: () => ok(over.categories ?? CATEGORIES),
    listUnfinalisedPayRunLeave: () => ok([]),
    listApprovedLeave: () => ok([]),
    getBalances: () => ok([]),
    ...over.eh,
  } as unknown as LeaveEhClient;
  return checkLeaveSetup({ fileText: over.file ?? FILE, ct, eh });
}
const annual = (change: Partial<PolicyType>) => [{ ...TYPES[0]!, ...change }, TYPES[1]!];

describe("npm run leave:check", () => {
  it("passes a mapping that matches both systems, and lists both to copy IDs from", async () => {
    const { problems, listing } = await check();
    expect(problems).toEqual([]);
    expect(listing.join("\n")).toContain("type-annual");
    expect(listing.join("\n")).toContain("704");
  });

  it.each([
    ["a policy in days", { types: annual({ policies: [policy("policy-full-time", { unit: "days" })] }) }, /is in days/],
    ["a policy with no limit", { types: annual({ policies: [policy("policy-full-time", { accrualType: "unlimited" })] }) }, /"unlimited" accrual/],
    ["a policy Connecteam adds hours to", { types: annual({ policies: [policy("policy-full-time", { accrualType: "hourly" })] }) }, /"hourly" accrual/],
    ["a policy nobody has confirmed", { types: annual({ policies: [policy("policy-new")] }) }, /\(policy-new\) isn't confirmed/],
    ["a policy type with no policies", { types: annual({ policies: [] }) }, /has no policies/],
    ["a policy type that isn't there", { types: [TYPES[1]!] }, /no policy type type-annual/],
    ["the wrong Connecteam name", { types: annual({ name: "Long service" }) }, /calls policy type type-annual "Long service"/],
    ["an EH category in days", { categories: [{ ...CATEGORIES[0]!, unit: "Days" as const }, CATEGORIES[1]!] }, /is in days/],
    ["an EH category with no balance", { categories: [{ ...CATEGORIES[0]!, untracked: true }, CATEGORIES[1]!] }, /keeps no balance/],
    ["an EH category that isn't there", { categories: [CATEGORIES[1]!] }, /no leave category 701/],
    ["the wrong EH name", { categories: [{ ...CATEGORIES[0]!, name: "Toil" }, CATEGORIES[1]!] }, /calls leave category 701 "Toil"/],
  ])("refuses %s", async (_, over, expected) => {
    expect((await check(over)).problems).toEqual([expect.stringMatching(expected)]);
  });

  it("refuses a key that can't read leave or pay runs: the balances would never update", async () => {
    const refused = async () => failed(403, "EH answered 403");
    expect((await check({ eh: { listUnfinalisedPayRunLeave: refused } })).problems).toEqual([expect.stringMatching(/pay runs.*EH answered 403/)]);
    expect((await check({ eh: { anyEmployeeId: refused } })).problems).toEqual([expect.stringMatching(/employees.*EH answered 403/)]);
    expect((await check({ eh: { listApprovedLeave: refused } })).problems).toEqual([expect.stringMatching(/leave.*EH answered 403/)]);
  });

  it("never passes a system it couldn't read", async () => {
    const down = async () => failed(503, "it answered 503");
    expect((await check({ ct: { listPolicyTypes: down } })).problems).toEqual([expect.stringMatching(/Couldn't read Connecteam's policy types/)]);
    expect((await check({ eh: { listCategories: down } })).problems).toEqual([expect.stringMatching(/Couldn't read EH's leave categories/)]);
  });

  it("with the placeholder still there, refuses it and still lists what to choose from", async () => {
    const { problems, listing } = await check({ file: readFileSync("clients/_example/leave-types.json", "utf8") });
    expect(problems.join()).toContain("still has the example's ID");
    expect(listing.length).toBeGreaterThan(4);
  });
});
