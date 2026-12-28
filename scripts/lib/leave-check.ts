/**
 * The checks behind `npm run leave:check`: the Leave type mapping against
 * Connecteam and EH, and that the EH key can read what a Balance refresh reads.
 * Read-only. A system that can't be read in full is a problem, never a pass.
 */
import type { LeaveConnecteamClient, PolicyType } from "../../src/leave/connecteam.js";
import type { LeaveCategory, LeaveEhClient } from "../../src/leave/eh.js";
import type { Failure, Result } from "../../src/leave/http.js";
import { checkLeaveTypesFile, type PairToCheck } from "../../src/leave/leave-types.js";

const COPY_ID = "Copy the ID from the list above.";

export async function checkLeaveSetup(input: {
  /** The mapping file, or undefined when there's none. */
  fileText: string | undefined;
  ct: LeaveConnecteamClient;
  eh: LeaveEhClient;
}): Promise<{ problems: string[]; listing: string[]; mapped: number }> {
  const { ct, eh } = input;
  const { pairs, problems } = checkLeaveTypesFile(input.fileText);

  const types = take(await ct.listPolicyTypes(), problems, "Couldn't read Connecteam's policy types");
  const categories = take(await eh.listCategories(), problems, "Couldn't read EH's leave categories");
  take(await eh.listUnfinalisedPayRunLeave(), problems, "Couldn't read EH's pay runs, which every balance needs");
  const someone = take(await eh.anyEmployeeId(), problems, "Couldn't read EH's employees");
  if (someone !== null) {
    take(await eh.listApprovedLeave(someone), problems, "Couldn't read a person's leave in EH");
    take(await eh.getBalances(someone), problems, "Couldn't read a person's leave balances in EH");
  }

  for (const pair of pairs) {
    const found = [
      ...(types && pair.connecteam ? connecteamProblems(pair.connecteam, types) : []),
      ...(categories && pair.eh ? ehProblems(pair.eh, categories) : []),
    ];
    problems.push(...found.map((one) => `${pair.label}: ${one}`));
  }
  const listing = [...(types ? listPolicyTypes(types) : []), ...(categories ? listCategories(categories) : [])];
  return { problems, listing, mapped: pairs.length };
}

/** What a pass can't promise: Connecteam's API doesn't show these settings. */
export const CONFIRM_BY_HAND = [
  "Connecteam's API doesn't show these, so check them by hand on every mapped policy:",
  "  - the accrual is 0 hours per cycle, and \"Limit negative balance\" is on, at 0 hours",
  "  - the visibility is \"Fully visible\"",
  "  - \"Time off request requires admins approval\" is on",
];

function take<T>(result: Result<T>, problems: string[], problem: string): T | null {
  if (result.outcome === "ok") return result.data;
  problems.push(`${problem}: ${why(result)}.`);
  return null;
}

function why(failure: Failure): string {
  return failure.outcome === "paused" ? "too few Connecteam calls are left today" : failure.reason;
}

function connecteamProblems(side: NonNullable<PairToCheck["connecteam"]>, types: PolicyType[]): string[] {
  const { policyTypeId: id, name, confirmedPolicyIds } = side;
  const found = types.find((one) => one.id === id);
  if (!found) return [`Connecteam has no policy type ${id}. ${COPY_ID}`];
  const problems = wrongName(`Connecteam calls policy type ${id}`, found.name, name);
  if (found.policies.length === 0) problems.push("the Connecteam policy type has no policies. Add one in Connecteam, or remove the pair.");
  for (const policy of found.policies) {
    const which = `policy ${JSON.stringify(policy.name)}`;
    if (policy.unit !== "hours") {
      problems.push(`${which} is in ${policy.unit}. Use a policy type whose policies are all in hours.`);
    } else if (policy.accrualType !== "fixed") {
      problems.push(`${which} has "${policy.accrualType}" accrual. In Connecteam, give it a limit with fixed accrual of 0 hours.`);
    } else if (!confirmedPolicyIds.includes(policy.id)) {
      problems.push(`${which} (${policy.id}) isn't confirmed. Check its settings by hand (listed below), then add its ID to confirmedPolicyIds.`);
    }
  }
  return problems;
}

function ehProblems(side: NonNullable<PairToCheck["eh"]>, categories: LeaveCategory[]): string[] {
  const { leaveCategoryId: id, name } = side;
  const found = categories.find((one) => one.id === id);
  if (!found) return [`EH has no leave category ${id}. ${COPY_ID}`];
  const problems = wrongName(`EH calls leave category ${id}`, found.name, name);
  if (found.unit !== "Hours") problems.push(`the EH leave category is in ${found.unit.toLowerCase()}. Only one in hours can be shown: remove the pair.`);
  if (found.untracked) problems.push("EH keeps no balance for this leave category, so there's nothing to show. Remove the pair.");
  return problems;
}

/** Names never choose a pair. They only show up an ID copied from the wrong row. */
function wrongName(whoCallsIt: string, live: string, inFile: string | null): string[] {
  if (inFile === null || live.trim() === inFile.trim()) return [];
  return [`${whoCallsIt} ${JSON.stringify(live)}, but the file says ${JSON.stringify(inFile)}. Check it's the right one, then correct the name.`];
}

function listPolicyTypes(types: PolicyType[]): string[] {
  return [
    "Connecteam policy types:",
    ...types.flatMap(({ id, name, policies }) => [
      `  ${id}  ${JSON.stringify(name)}`,
      ...policies.map((one) => `    policy ${one.id}  ${JSON.stringify(one.name)}  ${one.unit}, ${one.accrualType} accrual`),
    ]),
  ];
}

function listCategories(categories: LeaveCategory[]): string[] {
  return [
    "EH leave categories:",
    ...categories.map((one) => `  ${one.id}  ${JSON.stringify(one.name)}  ${one.unit.toLowerCase()}${one.untracked ? ", no balance kept" : ""}`),
  ];
}
