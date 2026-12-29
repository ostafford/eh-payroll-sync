/**
 * Who may have super in Connecteam that never reached EH (#266). Before that
 * fix, a Linked employee who filled in super after the link had it recorded
 * in their Baseline without it being sent, and nothing in the database says
 * so. This compares each Linked employee's mapped super with the funds EH
 * holds for them.
 *
 * Read-only. Super values are compared in memory; only ids leave here (ADR-0001).
 */
import { applyFieldMap, leftOutBy, type ConnecteamUser } from "../../src/mapping/apply.js";
import type { FieldMap } from "../../src/mapping/schema.js";
import type { EhSuperFund } from "../../src/eh/types.js";
import { FOLLOW_UP } from "../../src/mapping/rules.js";
import { UNIT, unitsOf } from "../../src/sync/baseline.js";
import { mapAtOnce } from "./map-at-once.js";
import { differingDetails, withSuperFunds } from "./link-details.js";

/** A Linked employee, by id. */
export interface LinkedPair {
  ctUserId: number;
  ehEmployeeId: string | null;
}

export interface SuperCheckInput {
  linked: readonly LinkedPair[];
  users: readonly ConnecteamUser[];
  fieldMap: FieldMap;
  /** An EH employee's super funds, or null when they couldn't be read. */
  readFunds(ehEmployeeId: string): Promise<readonly EhSuperFund[] | null>;
}

export interface SuperCheckResult {
  /** How many Linked employees there are. */
  checked: number;
  /** Super in Connecteam, no fund in EH: almost certainly never sent. */
  noFund: LinkedPair[];
  /** Super in Connecteam, and none of EH's funds is known to be it: never sent, or EH was kept up to date by hand. A self-managed fund can't be compared, so it's here. */
  differs: LinkedPair[];
  /** Not an active Connecteam user, or EH's funds couldn't be read. */
  unchecked: LinkedPair[];
}

/** What tells one fund from another. Its name is typed freely, and the allocation is the sync's own constant. */
const IDENTIFYING = ["superFund1_ProductCode", "superFund1_MemberNumber"];

/** EH fund lists read at once: a few, to stay well inside EH's rate limit. */
const READS_AT_ONCE = 4;

export async function superCheck({ linked, users, fieldMap, readFunds }: SuperCheckInput): Promise<SuperCheckResult> {
  const byId = new Map(users.map((u) => [u.userId, u]));
  const verdictOf = async (pair: LinkedPair): Promise<"noFund" | "differs" | "unchecked" | null> => {
    const user = byId.get(pair.ctUserId);
    if (!user) return "unchecked";
    if (leftOutBy(user, fieldMap)) return null;
    const mapped = applyFieldMap(user, fieldMap);
    const ours = unitsOf(mapped.payload, fieldMap)[UNIT.super];
    // A self-managed fund maps to nothing: the sync never sends it.
    if (!ours && !mapped.followUps.includes(FOLLOW_UP.smsfSuper)) return null;
    const funds = pair.ehEmployeeId === null ? null : await readFunds(pair.ehEmployeeId);
    if (funds === null) return "unchecked";
    if (funds.length === 0) return "noFund";
    if (!ours) return "differs";
    const fund = Object.fromEntries(Object.entries(ours).filter(([field]) => IDENTIFYING.includes(field)));
    return funds.some((f) => differingDetails(fund, withSuperFunds({}, [f]), fieldMap).length === 0) ? null : "differs";
  };

  const verdicts = await mapAtOnce(linked, READS_AT_ONCE, verdictOf);
  const all = (verdict: string) => linked.filter((_, i) => verdicts[i] === verdict);
  return { checked: linked.length, noFund: all("noFund"), differs: all("differs"), unchecked: all("unchecked") };
}

/** Whether anyone is listed. */
export function needsLook(r: SuperCheckResult): boolean {
  return r.noFund.length + r.differs.length + r.unchecked.length > 0;
}

export function renderSuperCheck(r: SuperCheckResult): string {
  const group = (title: string, pairs: readonly LinkedPair[]) =>
    pairs.length === 0
      ? []
      : ["", `${title} (${pairs.length}):`, ...pairs.map((p) => `  Connecteam user ${p.ctUserId}, EH employee ${p.ehEmployeeId ?? "not recorded"}`)];
  const lines = [
    `Linked employees: ${r.checked}. Nothing was changed.`,
    ...group("Super in Connecteam, no super fund in EH. Enter it in EH by hand", r.noFund),
    ...group("EH holds a different super fund, or Connecteam has a self-managed one, which can't be compared. Check which is right, and fix EH by hand if it's Connecteam's", r.differs),
    ...group("Couldn't be checked (not an active Connecteam user, or EH's funds couldn't be read). Check by hand", r.unchecked),
  ];
  if (!needsLook(r)) lines.push("", "Nobody to look at: every Linked employee's super in Connecteam is in EH.");
  return lines.join("\n");
}
