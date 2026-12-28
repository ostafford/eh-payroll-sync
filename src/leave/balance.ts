/**
 * The Mirrored balance: EH's Leave balance less Committed leave. Pure.
 *
 * EH takes leave off its balance only when the pay run is finalised, so each
 * stage before that is taken off here: approved and in no pay run, then in a
 * draft one. `hoursApplied` fills in as soon as leave goes into a draft.
 */
import type { ApprovedRequest } from "./connecteam.js";
import type { ApprovedLeave, PayRunLeave } from "./eh.js";
import type { LeaveType } from "./leave-types.js";

/** One person's figures. Lists may hold other leave types too. */
export interface LeaveFigures {
  /** EH's balance for this leave type. */
  ehBalance: number;
  /** Every approved leave record EH has for them. */
  leave: readonly ApprovedLeave[];
  /** Their leave in pay runs that aren't finalised. */
  payRunLeave: readonly Omit<PayRunLeave, "employeeId">[];
  /** Their approved Connecteam requests. */
  requests: readonly ApprovedRequest[];
  /** `YYYY-MM-DD`. */
  today: string;
}

export interface MirroredBalance {
  /** Null when a request counts but Connecteam doesn't say how many hours it is. */
  hours: number | null;
  /** Upcoming requests approved in Connecteam that EH has no leave for. Nobody should have approved them there (phase 1). */
  notInEh: ApprovedRequest[];
}

export function mirroredBalance(type: LeaveType, figures: LeaveFigures): MirroredBalance {
  const ofCategory = <T extends { leaveCategoryId: number }>(rows: readonly T[]) =>
    rows.filter((row) => row.leaveCategoryId === type.leaveCategoryId);

  const unapplied = sum(ofCategory(figures.leave).map((one) => Math.max(0, one.totalHours - one.hoursApplied)));
  const inDraftPayRuns = sum(ofCategory(figures.payRunLeave).map((one) => one.hours));
  // Leave of any type counts as EH having it: payroll may have entered it as a different one on purpose.
  const notInEh = figures.requests.filter(
    (request) =>
      request.policyTypeId === type.policyTypeId &&
      request.endDate >= figures.today &&
      !figures.leave.some((one) => one.fromDate <= request.endDate && request.startDate <= one.toDate),
  );
  if (notInEh.some((request) => request.hours === null)) return { hours: null, notInEh };

  const requested = sum(notInEh.map((request) => request.hours ?? 0));
  const hours = Math.max(0, toHundredths(figures.ehBalance - unapplied - inDraftPayRuns - requested));
  return { hours, notInEh };
}

/** Connecteam and EH can differ in the last decimals, so balances are set and compared in hundredths. */
export function toHundredths(hours: number): number {
  return Math.round(hours * 100) / 100;
}

function sum(numbers: readonly number[]): number {
  return numbers.reduce((total, one) => total + one, 0);
}
