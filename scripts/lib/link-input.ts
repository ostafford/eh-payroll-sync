/**
 * The link stage's input to {@link buildLinkList} (#154), from what the stage
 * fetched: Connecteam's users and onboarding assignments, EH's employee list
 * and the D1 rows. Pure - the script does the fetching. Reads names, emails,
 * mobiles, Payroll IDs and status only: never a TFN or date of birth.
 */
import type { ConnecteamUser, OnboardingAssignment } from "../../src/connecteam/types.js";
import { payrollIdOf } from "../../src/mapping/apply.js";
import type { PayrollIdSource } from "../../src/mapping/schema.js";
import { heldCandidateIds } from "../../src/sync/precheck.js";
import type { EhSuperFundsRead } from "./link-details.js";
import type { LinkAnswer } from "./link-answers.js";
import type { LinkEhEmployee, LinkListInput, LinkPendingRow } from "./link-list.js";

/** An `employee_map` row, with the Payroll ID stored at the first sync or link. */
export interface LinkStageMapRow {
  ctUserId: number;
  ehEmployeeId: string | null;
  lastOutcome: string | null;
  externalId: string | null;
}

export interface LinkStageData {
  /** Every Connecteam user, archived ones too. */
  ctUsers: readonly ConnecteamUser[];
  /** EH's employee list as the API returns it. */
  ehEmployees: readonly Record<string, unknown>[];
  assignments: readonly OnboardingAssignment[];
  employeeMap: readonly LinkStageMapRow[];
  pendingLinks: readonly LinkPendingRow[];
  /** Each person's latest `existing_match` detail from `sync_log`. */
  heldDetails: readonly { ctUserId: number; detail: string | null }[];
  /** Connecteam user ids an earlier save left undecided (#264). Absent in saved data from before. */
  undecided?: readonly number[];
  /** Ones an earlier save marked "don't link" while flagged (#264). */
  dontLink?: readonly number[];
  /** Ones the admin left out of the sync one by one (#312). */
  notIncluded?: readonly number[];
  /** The link stage has been finished once with everyone not found asked about (#311). */
  listDone?: boolean;
  /** Answers an earlier run saved as they were given, but never finished with (#311). */
  answers?: readonly LinkAnswer[];
  payrollIdFrom: PayrollIdSource;
  /** The field map's EH Employee ID hint (#226), when it sets one: a Connecteam field read only to suggest links. */
  ehEmployeeIdHint?: { customFieldId: number };
  /**
   * EH's super funds for each employee the bulk list shows none for (#236),
   * read because the list leaves out a fund with no USI. Absent in saved
   * data from before, which then compares the bulk list alone.
   */
  ehSuperFunds?: readonly EhSuperFundsRead[];
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const textOrNull = (v: unknown): string | null => text(v) || null;

function ehEmployee(e: Record<string, unknown>): LinkEhEmployee {
  return {
    id: String(e.id),
    firstName: text(e.firstName),
    surname: text(e.surname),
    email: textOrNull(e.emailAddress),
    externalId: textOrNull(e.externalId),
    ...(text(e.preferredName) ? { preferredName: text(e.preferredName) } : {}),
    ...(text(e.mobilePhone) ? { mobile: text(e.mobilePhone) } : {}),
    ...(typeof e.status === "string" ? { status: e.status } : {}),
  };
}

/** Their EH Employee ID hint, when the map sets one and their field holds it. */
function hintOf(u: ConnecteamUser, from: LinkStageData["ehEmployeeIdHint"]): { ehEmployeeIdHint?: string } {
  const value = from ? payrollIdOf(u, from) : undefined;
  return value ? { ehEmployeeIdHint: value } : {};
}

export function linkListInput(data: LinkStageData): LinkListInput {
  // Fixed at the first sync or link, so a later edit to the field can't re-key them (ADR-0011).
  const stored = new Map(data.employeeMap.flatMap((m) => (m.externalId ? [[m.ctUserId, m.externalId] as const] : [])));
  return {
    ctUsers: data.ctUsers.filter((u) => !u.isArchived).map((u) => ({
      ctUserId: u.userId,
      firstName: text(u.firstName),
      lastName: text(u.lastName),
      email: textOrNull(u.email),
      ...(text(u.phoneNumber) ? { mobile: text(u.phoneNumber) } : {}),
      payrollId: stored.get(u.userId) ?? payrollIdOf(u, data.payrollIdFrom) ?? String(u.userId),
      ...hintOf(u, data.ehEmployeeIdHint),
    })),
    ehEmployees: data.ehEmployees.map(ehEmployee),
    assignments: data.assignments,
    employeeMap: data.employeeMap.map(({ ctUserId, ehEmployeeId, lastOutcome }) => ({ ctUserId, ehEmployeeId, lastOutcome })),
    pendingLinks: data.pendingLinks,
    undecided: new Set(data.undecided),
    dontLink: new Set(data.dontLink),
    notIncluded: new Set(data.notIncluded),
    listDone: data.listDone === true,
    heldCandidates: new Map(
      data.heldDetails.flatMap(({ ctUserId, detail }) => {
        const ids = heldCandidateIds(detail);
        return ids.length ? [[ctUserId, ids] as const] : [];
      }),
    ),
  };
}
