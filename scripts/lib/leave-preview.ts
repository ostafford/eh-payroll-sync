/**
 * The table behind `npm run leave:preview`: each person's balances now, and
 * what a refresh would set. Same reads and same sums as the Worker
 * ({@link planBalances}), and it writes nothing.
 *
 * It names people, so it's only ever printed, never saved.
 */
import type { LeaveType } from "../../src/leave/leave-types.js";
import { PEOPLE_PER_JOB, type LeavePerson } from "../../src/leave/people.js";
import { planBalances, type Figure, type PersonPlan, type RefreshDeps, type SkipReason } from "../../src/leave/refresh.js";
import { toHundredths } from "../../src/leave/balance.js";

const WHY: Record<SkipReason, string> = {
  no_eh_balance: "left alone: EH has no balance for it",
  eh_balance_not_in_hours: "left alone: EH keeps it in days or weeks, not hours",
  not_on_policy: "left alone: the person isn't on this Connecteam policy",
  request_without_hours: "left alone: Connecteam doesn't say how long an approved request is",
};
const HEADER = ["Name", "Leave type", "EH balance", "Connecteam now", "Would be", ""];

export interface LeavePreviewDeps extends RefreshDeps {
  people: readonly LeavePerson[];
  /** Connecteam names by CT User ID. */
  names: ReadonlyMap<number, string>;
  onProgress?: (done: number) => void;
}

/** `complete` is false when someone's figures couldn't be read. Throws when a read everyone needs fails. */
export async function leavePreview(deps: LeavePreviewDeps): Promise<{ lines: string[]; complete: boolean }> {
  const { people, types, names } = deps;
  const plans: PersonPlan[] = [];
  for (let from = 0; from < people.length; from += PEOPLE_PER_JOB) {
    const plan = await planBalances(people.slice(from, from + PEOPLE_PER_JOB), deps);
    if (plan.outcome === "paused") {
      throw new Error("Too few Connecteam calls are left today, and onboarding needs them. Try again tomorrow.");
    }
    if (plan.outcome === "failed") throw new Error(plan.reason);
    plans.push(...plan.data);
    deps.onProgress?.(plans.length);
  }

  const nameOf = (plan: PersonPlan) => names.get(plan.person.ctUserId) ?? `Connecteam user ${plan.person.ctUserId}`;
  plans.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const rows = plans.flatMap((plan) => plan.figures.map((figure) => [nameOf(plan), figure.type.name, ...describe(figure, plan)]));
  const changes = plans.flatMap((plan) => plan.figures).filter(isChange).length;

  const lines = [
    ...table([HEADER, ...rows]),
    "",
    `${plans.length} ${plans.length === 1 ? "person" : "people"}, ${changes} balance${changes === 1 ? "" : "s"} would change.`,
    ...section(
      "No figures for these people:",
      plans.flatMap((plan) => (noFigures(plan) ? [`${nameOf(plan)}: ${noFigures(plan)}`] : [])),
    ),
    ...section(
      "Approved in Connecteam, but not in EH. The hours are taken off above. Enter them in EH, or decline them in Connecteam:",
      plans.flatMap((plan) => plan.notInEh.map((one) => `${nameOf(plan)}: ${span(one.startDate, one.endDate)}`)),
    ),
    ...section(
      "Approved in EH, ended over 60 days ago, but never put in a pay run. It lowers the balance until payroll deals with it:",
      plans.flatMap((plan) =>
        plan.neverApplied.map(
          (one) => `${nameOf(plan)}: ${typeName(types, one.leaveCategoryId)}, ${span(one.fromDate, one.toDate)}, ${hours(one.totalHours - one.hoursApplied)} h`,
        ),
      ),
    ),
  ];
  return { lines, complete: plans.every((plan) => plan.status !== "failed") };
}

function describe(figure: Figure, plan: PersonPlan): string[] {
  if ("skipped" in figure) return ["–", "–", "–", WHY[figure.skipped]];
  const note = isChange(figure) ? "changes" : "same";
  return [
    figure.ehBalance === null ? "–" : hours(figure.ehBalance),
    hours(figure.current),
    hours(figure.next),
    plan.status === "left" ? `${note}: they've left` : note,
  ];
}

function isChange(figure: Figure): boolean {
  return !("skipped" in figure) && toHundredths(figure.current) !== figure.next;
}

function noFigures(plan: PersonPlan): string | null {
  if (plan.status === "failed") return `couldn't be read (${plan.reason})`;
  if (plan.status === "not_in_eh") return "EH has no employee with their stored ID";
  if (plan.status === "left" && plan.person.zeroed) return "they've left, and were already set to 0";
  return null;
}

function section(title: string, items: string[]): string[] {
  return items.length === 0 ? [] : ["", title, ...items.map((item) => `  ${item}`)];
}

function table(rows: string[][]): string[] {
  const widths = HEADER.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
  return rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd());
}

function typeName(types: readonly LeaveType[], leaveCategoryId: number): string {
  return types.find((type) => type.leaveCategoryId === leaveCategoryId)?.name ?? "";
}

function span(from: string, to: string): string {
  return from === to ? from : `${from} to ${to}`;
}

function hours(value: number): string {
  return value.toFixed(2);
}
