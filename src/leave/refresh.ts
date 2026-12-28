/**
 * A Balance refresh for one group of people: read EH and Connecteam, work out
 * each Mirrored balance, and set the ones that differ. It keeps nothing itself:
 * the caller stores the records. Safe to repeat, as a write overwrites.
 *
 * If anything a person's figures need can't be read, nothing is written for
 * them. `npm run leave:preview` uses {@link planBalances} too, so its table is
 * what a refresh would write.
 */
import { mirroredBalance, toHundredths } from "./balance.js";
import type { ApprovedRequest, LeaveConnecteamClient } from "./connecteam.js";
import type { ApprovedLeave, LeaveBalance, LeaveEhClient } from "./eh.js";
import type { Failure, Result } from "./http.js";
import type { LeaveType } from "./leave-types.js";
import type { LeaveMode } from "./settings.js";
import type { LeavePerson, PersonRecord } from "./people.js";

export interface RefreshDeps {
  eh: LeaveEhClient;
  ct: LeaveConnecteamClient;
  types: readonly LeaveType[];
  /** Epoch ms. */
  now: number;
}

/** Why one of a person's leave types was left alone. */
export type SkipReason =
  /** EH has no balance for it, which isn't the same as 0. */
  | "no_eh_balance"
  | "eh_balance_not_in_hours"
  /** They aren't on the Connecteam policy type, so there's nothing to set. */
  | "not_on_policy"
  | "connecteam_balance_not_in_hours"
  /** A request counts, but Connecteam doesn't say how many hours it is. */
  | "request_without_hours";

export type Figure =
  /** `ehBalance` is null for someone who's left: theirs goes to 0 whatever EH says. */
  | { type: LeaveType; ehBalance: number | null; current: number; next: number }
  | { type: LeaveType; skipped: SkipReason };

export interface PersonPlan {
  person: LeavePerson;
  status: "active" | "left" | "not_in_eh" | "failed";
  /** Why, when `failed`. Safe to log. */
  reason?: string;
  /** One for each mapped leave type. Empty when there's nothing to set. */
  figures: Figure[];
  /** Requests approved in Connecteam that EH has no leave for. */
  notInEh: ApprovedRequest[];
  /** Approved leave that ended over 60 days ago and was never put in a pay run. It lowers the balance until payroll deals with it. */
  neverApplied: ApprovedLeave[];
}

export interface RefreshCounts {
  /** Balances that differ from Connecteam's. In preview they're only counted. */
  changed: number;
  written: number;
  unchanged: number;
  skipped: Partial<Record<SkipReason, number>>;
}

export interface RefreshOutcome {
  /** `retry`: something failed, so the same group should be tried again. `paused`: too few Connecteam calls are left today. */
  status: "done" | "retry" | "paused";
  /** The first thing that failed. Safe to log. */
  reason?: string;
  records: PersonRecord[];
  counts: RefreshCounts;
  notInEh: ApprovedRequest[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Connecteam refuses a range that ends 365 days out. */
const REQUEST_DAYS = 364;
const NEVER_APPLIED_DAYS = 60;

export async function refreshGroup(people: readonly LeavePerson[], deps: RefreshDeps, mode: Exclude<LeaveMode, "off">): Promise<RefreshOutcome> {
  const counts: RefreshCounts = { changed: 0, written: 0, unchanged: 0, skipped: {} };
  const outcome: RefreshOutcome = { status: "done", records: [], counts, notInEh: [] };
  const plan = await planBalances(people, deps);
  if (plan.outcome === "paused") return { ...outcome, status: "paused" };
  if (plan.outcome === "failed") {
    return { ...outcome, status: "retry", reason: plan.reason, records: people.map((p) => ({ ctUserId: p.ctUserId, result: "failed" })) };
  }

  for (const { person, status, figures, notInEh, reason } of plan.data) {
    outcome.notInEh.push(...notInEh);
    const { ctUserId } = person;
    let failure = status === "failed" ? reason : undefined;
    let skipped = false;
    for (const figure of figures) {
      if ("skipped" in figure) {
        skipped = true;
        counts.skipped[figure.skipped] = (counts.skipped[figure.skipped] ?? 0) + 1;
        continue;
      }
      if (!isChange(figure)) {
        counts.unchanged++;
        continue;
      }
      counts.changed++;
      if (mode !== "on") continue;
      const set = await deps.ct.setBalance(figure.type.policyTypeId, ctUserId, figure.next);
      if (set.outcome === "paused") return { ...outcome, status: "paused" };
      if (set.outcome === "failed") failure ??= set.reason;
      else counts.written++;
    }

    if (failure !== undefined) {
      outcome.status = "retry";
      outcome.reason ??= failure;
      outcome.records.push({ ctUserId, result: "failed" });
    } else if (status === "left") {
      // Preview set nothing to 0, so it mustn't say it did.
      // Nor while a policy is in days: that balance still has to go to 0 once it's fixed.
      const done = !figures.some((figure) => "skipped" in figure && figure.skipped === "connecteam_balance_not_in_hours");
      outcome.records.push({ ctUserId, result: "left", ...(mode === "on" && !person.zeroed && done ? { zeroed: true } : {}) });
    } else if (status === "not_in_eh") {
      outcome.records.push({ ctUserId, result: "not_in_eh" });
    } else {
      outcome.records.push({ ctUserId, result: skipped ? "partly_skipped" : "ok", ...(person.zeroed ? { zeroed: false } : {}) });
    }
  }
  return outcome;
}

/** Reads everything and works out each person's figures. Writes nothing. */
export async function planBalances(people: readonly LeavePerson[], deps: RefreshDeps): Promise<Result<PersonPlan[]>> {
  const { eh, ct, types, now } = deps;
  const today = perthDate(now);
  const endDates = await eh.getEndDates(people.map((p) => p.ehEmployeeId));
  if (endDates.outcome !== "ok") return endDates;

  const plans = people.map((person): PersonPlan => {
    const endDate = endDates.data.get(person.ehEmployeeId);
    const status = endDate === undefined ? "not_in_eh" : endDate !== null && endDate < today ? "left" : "active";
    return { person, status, figures: [], notInEh: [], neverApplied: [] };
  });
  const active = () => plans.filter((plan) => plan.status === "active");

  // The order matters. Leave moves from a record, to a draft pay run, to off the balance. Reading in that
  // order means leave that moves while we read is taken off twice until the next refresh, never not at all.
  // The exception is a draft deleted in between: its leave can be missed until the next refresh.
  const leave = await readEach(active(), (id) => eh.listApprovedLeave(id));
  if (leave.outcome !== "ok") return leave;
  const payRunLeave = active().length > 0 ? await eh.listUnfinalisedPayRunLeave() : ok([]);
  if (payRunLeave.outcome !== "ok") return payRunLeave;
  const balances = await readEach(active(), (id) => eh.getBalances(id));
  if (balances.outcome !== "ok") return balances;

  const toSet = plans.filter((plan) => plan.status === "active" || (plan.status === "left" && !plan.person.zeroed));
  if (toSet.length === 0) return ok(plans);
  const shown = new Map<string, Map<number, number | null>>();
  for (const { policyTypeId } of types) {
    const found = await ct.listBalances(policyTypeId, toSet.map((plan) => plan.person.ctUserId));
    if (found.outcome !== "ok") return found;
    shown.set(policyTypeId, new Map(found.data.map((one) => [one.userId, one.hours])));
  }
  // Last, so an approval made while the rest was being read still counts.
  const requests =
    active().length > 0
      ? await ct.listApprovedRequests({ from: today, to: perthDate(now + REQUEST_DAYS * DAY_MS) })
      : ok([]);
  if (requests.outcome !== "ok") return requests;

  for (const plan of toSet) {
    const { ctUserId, ehEmployeeId } = plan.person;
    const theirLeave = leave.data.get(ehEmployeeId) ?? [];
    for (const type of types) {
      const current = shown.get(type.policyTypeId)?.get(ctUserId);
      if (plan.status === "left") {
        const skipped = currentSkip(current);
        plan.figures.push(skipped ? { type, skipped } : { type, ehBalance: null, current: current!, next: 0 });
        continue;
      }
      const balance = balances.data.get(ehEmployeeId)?.find((one) => one.leaveCategoryId === type.leaveCategoryId);
      const { hours, notInEh } = mirroredBalance(type, {
        ehBalance: balance?.ehBalance ?? 0,
        leave: theirLeave,
        payRunLeave: payRunLeave.data.filter((one) => one.employeeId === ehEmployeeId),
        requests: requests.data.filter((one) => one.userId === ctUserId),
        today,
      });
      plan.notInEh.push(...notInEh);
      const skipped = skipReason(balance, current, hours);
      plan.figures.push(skipped ? { type, skipped } : { type, ehBalance: balance!.ehBalance, current: current!, next: hours! });
    }
    const longAgo = perthDate(now - NEVER_APPLIED_DAYS * DAY_MS);
    plan.neverApplied = theirLeave.filter(
      (one) => one.toDate < longAgo && one.hoursApplied < one.totalHours && types.some((type) => type.leaveCategoryId === one.leaveCategoryId),
    );
  }
  return ok(plans);
}

/** Connecteam shows something other than it should. */
export function isChange(figure: Figure): boolean {
  return !("skipped" in figure) && toHundredths(figure.current) !== figure.next;
}

/** Today in Perth, where a last day ends. Perth has no daylight saving. */
export function perthDate(now: number): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** One read for each person, by EH employee ID. A person whose read fails is marked failed, and the rest go on. */
async function readEach<T>(plans: readonly PersonPlan[], read: (ehEmployeeId: number) => Promise<Result<T>>): Promise<Result<Map<number, T>>> {
  const found = new Map<number, T>();
  for (const plan of plans) {
    const result = await read(plan.person.ehEmployeeId);
    if (result.outcome === "paused") return result;
    if (result.outcome === "failed") Object.assign(plan, { status: "failed", reason: result.reason });
    else found.set(plan.person.ehEmployeeId, result.data);
  }
  return ok(found);
}

function skipReason(balance: LeaveBalance | undefined, current: number | null | undefined, hours: number | null): SkipReason | null {
  if (!balance) return "no_eh_balance";
  if (!balance.inHours) return "eh_balance_not_in_hours";
  return currentSkip(current) ?? (hours === null ? "request_without_hours" : null);
}

function currentSkip(current: number | null | undefined): SkipReason | null {
  if (current === undefined) return "not_on_policy";
  return current === null ? "connecteam_balance_not_in_hours" : null;
}

function ok<T>(data: T): Exclude<Result<T>, Failure> {
  return { outcome: "ok", data };
}
