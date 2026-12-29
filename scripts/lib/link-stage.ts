/**
 * The wizard's link stage (#154), end to end: load what it needs, build the
 * link list, let the admin work through the screen, and write the changed
 * `pending_link` rows. The script supplies the I/O: the API calls and D1 reads,
 * the terminal and `wrangler d1 execute`. No file is written; names and
 * emails stay on screen.
 */
import type { ConnecteamUser } from "../../src/connecteam/types.js";
import { applyFieldMap } from "../../src/mapping/apply.js";
import type { FieldMap } from "../../src/mapping/schema.js";
import { baselineAtConfirm } from "../../src/sync/baseline.js";
import type { EhEmployeePayload } from "../../src/eh/types.js";
import { compareKeys, type MatchKey } from "../../src/sync/precheck.js";
import { clearLinkBlockedSql, linkChanges, pendingLinkSql, requeueLinksSql, type LinkChanges, type LinkUpsert } from "./link-changes.js";
import { differingDetails, withSuperFunds, type DifferingDetail } from "./link-details.js";
import { linkListInput, type LinkStageData } from "./link-input.js";
import { buildLinkList, type LinkPendingRow } from "./link-list.js";
import { createLinkScreen, linkScreenPeople, type LinkScreen } from "./link-screen.js";

export interface LinkStageDeps {
  load(): Promise<LinkStageData>;
  /** Runs the screen until the admin saves or cancels. */
  drive(screen: LinkScreen): Promise<"save" | "cancel">;
  /** Runs SQL against the deployment's D1, through the built config. */
  execute(sql: string): Promise<void>;
  print(line: string): void;
  now(): number;
  /** Rehearsing against saved data: show the SQL, run nothing. */
  rehearsal?: boolean;
  /**
   * Run before the first deploy (ADR-0012): an empty Link list goes live only
   * once the admin confirms nobody is already in EH.
   */
  beforeDeploy?: { confirm(question: string): Promise<boolean> };
  /**
   * Take each confirmed pair's Baseline now and store it with the link
   * (#230), keyed by `BASELINE_KEY`. Without it, no Baseline is stored and
   * the link takes one at approval, as before.
   */
  baseline?: { secret: string; fieldMap: FieldMap };
}

export type LinkStageOutcome = "saved" | "unchanged" | "rehearsed" | "cancelled" | "unconfirmed";

const EMPTY_LIST_QUESTION =
  "The Link list is empty: everyone whose onboarding pack is approved will be created as a new employee in Employment Hero. Is nobody already in EH?";

/** How many people the Link list holds once `changes` are saved. */
function listSizeAfter(existing: readonly LinkPendingRow[], changes: LinkChanges): number {
  const removed = new Set(changes.remove);
  const ids = new Set(existing.map((p) => p.ctUserId).filter((id) => !removed.has(id)));
  for (const r of changes.upsert) ids.add(r.ctUserId);
  return ids.size;
}

/** The last screen: when the people on the Link list sync. */
function whenTheySync(print: (line: string) => void): void {
  print("");
  print("Held people sync at the next daily recheck, or straight away if their Connecteam profile is edited.");
  print("Everyone else on the Link list is linked when their onboarding pack is approved.");
}

/**
 * Each pair's details compared (#225): the mapped pack against EH's
 * bulk-list record, in memory only. The record has the super funds read for
 * it filled in first (#236), the one per-person read. TFN and date of birth
 * are read here and never shown, logged or stored: only the names of the
 * details that differ leave it.
 */
function detailsLookup(data: LinkStageData, fieldMap: FieldMap) {
  const users = new Map<number, ConnecteamUser>(data.ctUsers.map((u) => [u.userId, u]));
  const funds = new Map((data.ehSuperFunds ?? []).map((r) => [r.ehEmployeeId, r.funds]));
  const ehById = new Map(
    data.ehEmployees.map((e) => {
      const id = String(e.id);
      return [id, funds.has(id) ? withSuperFunds(e, funds.get(id)!) : e];
    }),
  );
  const mapped = new Map<number, ReturnType<typeof applyFieldMap>>();
  const cache = new Map<string, readonly DifferingDetail[]>();
  const mappedOf = (u: ConnecteamUser) => mapped.get(u.userId) ?? mapped.set(u.userId, applyFieldMap(u, fieldMap)).get(u.userId)!;
  return {
    users,
    ehById,
    mappedOf,
    /**
     * The Pre-create check keys that agree and differ for a pair (#226),
     * from the same in-memory pack and record: names only leave it.
     */
    checks(ctUserId: number, ehEmployeeId: string): { agree: readonly MatchKey[]; differs: readonly MatchKey[] } {
      const user = users.get(ctUserId);
      const eh = ehById.get(ehEmployeeId);
      return user && eh ? compareKeys(mappedOf(user).payload as EhEmployeePayload, eh) : { agree: [], differs: [] };
    },
    details(ctUserId: number, ehEmployeeId: string): readonly DifferingDetail[] {
      const key = `${ctUserId}:${ehEmployeeId}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const user = users.get(ctUserId);
      const eh = ehById.get(ehEmployeeId);
      const found = user && eh ? differingDetails(mappedOf(user).payload, eh, fieldMap) : [];
      cache.set(key, found);
      return found;
    },
  };
}

/**
 * The changes with each pair's Baseline (#230), taken with the Edit pop-up's
 * picks (Keep EH's where none was made), plus a re-confirm of every kept pair
 * that has none yet (confirmed before Baselines were stored). A stored
 * Baseline is kept unless the admin picked in that pair's pop-up (#224).
 */
async function withBaselines(
  data: LinkStageData,
  changes: LinkChanges,
  lookup: ReturnType<typeof detailsLookup>,
  { secret, fieldMap }: NonNullable<LinkStageDeps["baseline"]>,
): Promise<{ changes: LinkChanges; reconfirmed: number }> {
  const touched = new Set([...changes.remove, ...changes.upsert.map((r) => r.ctUserId)]);
  const unbaselined = data.pendingLinks.filter((p) => p.ehEmployeeId !== null && p.hasBaseline === false && !touched.has(p.ctUserId));
  const upsert: LinkUpsert[] = [];
  const reconfirm = new Set(unbaselined.map((p) => p.ctUserId));
  let reconfirmed = 0;
  for (const row of [...changes.upsert, ...unbaselined]) {
    const user = lookup.users.get(row.ctUserId);
    const eh = row.ehEmployeeId === null ? undefined : lookup.ehById.get(row.ehEmployeeId);
    if (!user || !eh) {
      // A kept pair with nothing to take a Baseline from is left as it was:
      // re-writing it would only move its confirmed_at, which keys its Link notice.
      if (!reconfirm.has(row.ctUserId)) upsert.push({ ctUserId: row.ctUserId, ehEmployeeId: row.ehEmployeeId, baseline: null });
      continue;
    }
    if (reconfirm.has(row.ctUserId)) reconfirmed++;
    const mapped = lookup.mappedOf(user);
    const useConnecteam = "useConnecteam" in row ? (row.useConnecteam ?? []) : [];
    const unmapped = mapped.issues.map((i) => i.ehField);
    const baseline = await baselineAtConfirm(mapped.payload, fieldMap, secret, { useConnecteam, unmapped, smsfAbn: mapped.smsfAbn });
    // The replace choice goes with it (#226): this run's, or the one a re-confirmed pair was saved with.
    const replace = row.externalIdToReplace === undefined ? {} : { externalIdToReplace: row.externalIdToReplace };
    upsert.push({ ctUserId: row.ctUserId, ehEmployeeId: row.ehEmployeeId, baseline, ...replace });
  }
  return { changes: { ...changes, upsert }, reconfirmed };
}

/** Each load step's elapsed time, for stderr (#224): "Connecteam users 3.1 s · EH employees 4.0 s". */
export function stepTimes(steps: ReadonlyArray<readonly [label: string, ms: number]>): string {
  return steps.map(([label, ms]) => `${label} ${(ms / 1000).toFixed(1)} s`).join(" · ");
}

/** Run `statements`, or in a rehearsal print what they would do (`would`) and them, running nothing. */
async function writeOrRehearse(deps: LinkStageDeps, statements: string, would: string): Promise<"written" | "rehearsed"> {
  if (deps.rehearsal) {
    deps.print(`Rehearsal: nothing written. It would ${would}.`);
    deps.print(statements);
    return "rehearsed";
  }
  await deps.execute(statements);
  return "written";
}

export async function runLinkStage(deps: LinkStageDeps): Promise<LinkStageOutcome> {
  const data = await deps.load();
  const input = linkListInput(data);
  const lookup = deps.baseline ? detailsLookup(data, deps.baseline.fieldMap) : undefined;
  const screen = createLinkScreen(buildLinkList(input), linkScreenPeople(input), lookup ? { details: lookup.details, checks: lookup.checks } : {});
  if ((await deps.drive(screen)) === "cancel") {
    deps.print("Nothing saved: the Link list is as it was.");
    return "cancelled";
  }
  const decisions = screen.decisions();
  const decided = linkChanges(input.pendingLinks, decisions);
  // Asked before anything is written, so a no leaves the list as it was.
  if (deps.beforeDeploy && listSizeAfter(input.pendingLinks, decided) === 0 && !(await deps.beforeDeploy.confirm(EMPTY_LIST_QUESTION))) {
    deps.print("Nothing saved, and nothing is live yet. Run the link stage again to add anyone already in EH.");
    return "unconfirmed";
  }
  const { changes, reconfirmed } =
    deps.baseline && lookup ? await withBaselines(data, decided, lookup, deps.baseline) : { changes: decided, reconfirmed: 0 };
  const at = deps.now();
  const sql = pendingLinkSql(changes, at);
  // Saving a pair, changed or not, lets its Can't-link alert post again if it still blocks (#227),
  // and lets the sweep retry it if it's already approved (#229).
  const pairUserIds = decisions.flatMap((d) => (d.onList && d.ehEmployeeId !== null ? [d.ctUserId] : []));
  const release = pairUserIds.length ? `${clearLinkBlockedSql(pairUserIds, at)}\n${requeueLinksSql(pairUserIds)}` : null;
  const released = `let Can't-link alerts for ${pairUserIds.length} pair${pairUserIds.length === 1 ? "" : "s"} post again and the sweep retry them`;
  if (!sql) {
    deps.print("No changes to the Link list.");
    const rehearsed = release !== null && (await writeOrRehearse(deps, release, released)) === "rehearsed";
    whenTheySync(deps.print);
    return rehearsed ? "rehearsed" : "unchanged";
  }
  const changed = changes.upsert.length - reconfirmed + changes.replaceChoiceOnly.length;
  const parts = [
    ...(changed || !reconfirmed ? [`${changed} link${changed === 1 ? "" : "s"} added or changed`] : []),
    ...(reconfirmed ? [`${reconfirmed} re-confirmed with a Baseline`] : []),
    ...(changes.remove.length ? [`${changes.remove.length} taken off the Link list`] : []),
  ];
  const what = parts.join(", ");
  const would = release ? `save ${what}, and ${released}` : `save ${what}`;
  if ((await writeOrRehearse(deps, release ? `${sql}\n${release}` : sql, would)) === "rehearsed") return "rehearsed";
  deps.print(`Saved: ${what}.`);
  whenTheySync(deps.print);
  return "saved";
}
