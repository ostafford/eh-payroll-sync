/**
 * The wizard's link stage (#154), end to end: load what it needs, build the
 * link list, let the admin work through the screen, and write the changed
 * `pending_link` rows, then offer to start or release linking (./link-trial.ts,
 * #258). Each answer is saved as it's given (#311, ./link-answers.ts), and none
 * takes effect until the stage is finished. The script supplies the I/O: the API calls and D1 reads,
 * the terminal and `wrangler d1 execute`. No file is written; names and
 * emails stay on screen.
 */
import type { ConnecteamUser } from "../../src/connecteam/types.js";
import { applyFieldMap, leftOutBy } from "../../src/mapping/apply.js";
import type { FieldMap } from "../../src/mapping/schema.js";
import { baselineAtConfirm, heldUnits } from "../../src/sync/baseline.js";
import type { LinkList } from "../../src/sync/linking.js";
import type { EhEmployeePayload } from "../../src/eh/types.js";
import { compareKeys, type MatchKey } from "../../src/sync/precheck.js";
import { CLEAR_ANSWERS_SQL, LINK_LIST_DONE_AT, saveAnswersSql, type LinkAnswer } from "./link-answers.js";
import { clearLinkBlockedSql, clearUnlinkedSql, linkChanges, pendingLinkSql, requeueLinksSql, saveUnlinkedSql, setMarkerSql, sweepAgainSql, type LinkChanges, type LinkDecision, type LinkUpsert } from "./link-changes.js";
import { differingDetails, withSuperFunds, type DifferingDetail } from "./link-details.js";
import { linkListInput, type LinkStageData } from "./link-input.js";
import { buildLinkList, type LinkListInput, type LinkPendingRow } from "./link-list.js";
import { createLinkScreen, linkScreenPeople, type LinkScreen } from "./link-screen.js";
import { offerLinking, type TrialCandidate } from "./link-trial.js";
import { linkBlockOf } from "./preflight.js";

export interface LinkStageDeps {
  load(): Promise<LinkStageData>;
  /** Runs the screen until the admin saves or cancels, calling `answered` after each key. */
  drive(screen: LinkScreen, answered: () => Promise<void>): Promise<"save" | "cancel">;
  /** Runs SQL against the deployment's D1, through the built config. */
  execute(sql: string): Promise<void>;
  /** The same for the answers, while the admin carries on (#311). */
  executeInBackground(sql: string): Promise<void>;
  /** Who is in EH through the sync by now (#312): someone can link while the screen is open. Not called in a rehearsal. */
  readSynced?(): Promise<readonly number[]>;
  /** Where linking is (#258), read afresh each time. Not called in a rehearsal. */
  readLinking(): Promise<LinkList>;
  /** Asks a yes / no question; anything but a yes is a no. */
  confirm(question: string): Promise<boolean>;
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
   * the link takes one itself, as before.
   */
  baseline?: { secret: string; fieldMap: FieldMap };
}

export type LinkStageOutcome = "saved" | "unchanged" | "rehearsed" | "cancelled" | "unconfirmed";

const peopleCount = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

const emptyListQuestion = (undecided: number) =>
  "The Link list is empty: everyone whose onboarding pack is approved will be created as a new employee in Employment Hero" +
  `${undecided ? `, except ${peopleCount(undecided)} left undecided, who will be held` : ""}. Is nobody ${undecided ? "else " : ""}already in EH?`;

/** How many people the Link list holds once `changes` are saved. */
function listSizeAfter(existing: readonly LinkPendingRow[], changes: LinkChanges): number {
  const removed = new Set(changes.remove);
  const ids = new Set(existing.map((p) => p.ctUserId).filter((id) => !removed.has(id)));
  for (const r of changes.upsert) ids.add(r.ctUserId);
  return ids.size;
}

/**
 * The pairs the save left on the Link list that the sync would try, in the
 * list's order. Someone archived or left out by the field map isn't one: the
 * sync skips them, so a trial with them in it would never finish.
 */
function trialCandidates(
  input: LinkListInput,
  decisions: readonly LinkDecision[],
  lookup: ReturnType<typeof detailsLookup> | undefined,
  leftOut: ReadonlySet<number>,
): TrialCandidate[] {
  const people = new Map(input.ctUsers.map((u) => [u.ctUserId, u]));
  const ownerOf = new Map(input.employeeMap.flatMap((m) => (m.ehEmployeeId ? [[m.ehEmployeeId, m.ctUserId] as const] : [])));
  return decisions.flatMap((d) => {
    const u = people.get(d.ctUserId);
    if (!d.onList || d.ehEmployeeId === null || !u || leftOut.has(d.ctUserId)) return [];
    const { ctUserId, ehEmployeeId, externalIdToReplace } = d;
    const replacing = externalIdToReplace
      ? { externalIdToReplace, keysAgree: (lookup?.checks(ctUserId, ehEmployeeId).agree.length ?? 0) > 0 }
      : null;
    const wouldBlock = linkBlockOf({ ctUserId, target: ehEmployeeId, payrollId: u.payrollId.trim(), eh: input.ehEmployees, ownerOf, replacing }) !== null;
    return [{ ctUserId, ehEmployeeId, name: `${u.firstName} ${u.lastName}`.trim(), wouldBlock }];
  });
}

/**
 * Each pair's details compared (#225): the mapped pack against EH's
 * bulk-list record, in memory only. The record has the super funds read for
 * it filled in first (#236), the one per-person read. TFN and date of birth
 * are read here and never shown, logged or stored: only the names of the
 * details that differ leave it. A bank account the sync would hold because
 * it isn't filled in (#258) isn't offered: it's sent whole once it is,
 * whatever is picked now.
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
      const held: readonly string[] = user ? heldUnits(mappedOf(user), fieldMap) : [];
      const found = user && eh ? differingDetails(mappedOf(user).payload, eh, fieldMap).filter((d) => !held.includes(d.unit)) : [];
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

/**
 * Saves the admin's answers as they're given (#311), one write at a time. The
 * first also marks everyone still to be asked about as undecided, so the sync
 * holds them if the stage isn't finished. A write that fails is tried again
 * with the next key, and the screen says so.
 */
function answerSaver(deps: LinkStageDeps, screen: LinkScreen, stored: readonly LinkAnswer[], alreadyMarked: ReadonlySet<number>) {
  let saved = screen.answers();
  // Held from the first answer, whatever they're answered since: no answer takes effect until the stage is finished.
  const asked = new Set(screen.undecided());
  const marked = new Set(alreadyMarked);
  /** Also anyone a failed write may have marked all the same. */
  const maybeMarked = new Set(alreadyMarked);
  let tried = false;
  let failed = false;
  let stopping = false;
  let writing: Promise<void> | null = null;
  const pending = () => saveAnswersSql(saved, screen.answers(), deps.now());
  const writeAll = async () => {
    for (let sql = pending(); sql !== null && !stopping; sql = pending()) {
      const now = screen.answers();
      for (const id of screen.undecided()) asked.add(id);
      const toMark = [...asked].filter((id) => !marked.has(id));
      for (const id of toMark) maybeMarked.add(id);
      const mark = saveUnlinkedSql("undecided", toMark, deps.now());
      tried = true;
      try {
        await deps.executeInBackground([mark, sql].filter((s) => s !== null).join("\n"));
      } catch {
        // Not shown as it is: it can hold the whole statement.
        failed = true;
        screen.answersSaved(false);
        return;
      }
      for (const id of toMark) marked.add(id);
      saved = now;
      failed = false;
      screen.answersSaved(true);
    }
  };
  const answered = async (): Promise<void> => {
    if (deps.rehearsal) return;
    writing ??= writeAll().finally(() => {
      writing = null;
    });
    await writing;
  };
  return {
    answered,
    /** Waits for the write in hand. Starts no other: what's left is about to go on the Link list. */
    async stop(): Promise<void> {
      stopping = true;
      await writing;
      stopping = false;
    },
    /** Waits for the write in hand, then tries whatever is left once more. */
    async flush(): Promise<void> {
      await writing;
      await answered();
    },
    /** Who the database has as undecided now, and who it may have. */
    marked: marked as ReadonlySet<number>,
    maybeMarked: maybeMarked as ReadonlySet<number>,
    count: () => saved.length,
    failed: () => failed,
    /** Whether `link_answer` may hold anything to clear. */
    used: () => tried || stored.length > 0,
  };
}

export async function runLinkStage(deps: LinkStageDeps): Promise<LinkStageOutcome> {
  // Before anything else, so a database without the linking state (the
  // migration not applied yet) stops here and not after a save.
  if (!deps.rehearsal) await deps.readLinking();
  const data = await deps.load();
  const input = linkListInput(data);
  const lookup = deps.baseline ? detailsLookup(data, deps.baseline.fieldMap) : undefined;
  const fieldMap = deps.baseline?.fieldMap;
  const leftOut = new Set(fieldMap ? data.ctUsers.filter((u) => leftOutBy(u, fieldMap)).map((u) => u.userId) : []);
  const list = buildLinkList(input);
  const screen = createLinkScreen(list, linkScreenPeople(input), {
    payrollIdFrom: data.payrollIdFrom,
    leftOut,
    answers: data.answers ?? [],
    ...(lookup ? { details: lookup.details, checks: lookup.checks } : {}),
  });
  const wasUndecided = new Set(data.undecided);
  const saver = answerSaver(deps, screen, data.answers ?? [], wasUndecided);
  const ended = await deps.drive(screen, saver.answered);
  // Before any other write, so a late one can't bring back an answer that's been cleared.
  await (ended === "save" ? saver.stop() : saver.flush());
  /** What an unfinished run leaves: the answers so far, and nothing acting on them. */
  const sayKept = () => {
    const n = saver.count();
    if (saver.failed()) deps.print("Your last answers couldn't be saved, so you'll be asked those again.");
    if (!saver.used()) return;
    deps.print(
      `${n} ${n === 1 ? "answer is" : "answers are"} saved, and none has taken effect: the Link list is as it was. ` +
        "Run the link stage again to carry on. Until you finish, anyone it asks about is held on approval, not created in EH.",
    );
  };
  if (ended === "cancel") {
    if (!saver.used()) deps.print("Nothing saved: the Link list is as it was.");
    sayKept();
    return "cancelled";
  }
  const synced = new Set(deps.rehearsal ? [] : await deps.readSynced?.());
  const linkedMeanwhile = list.rows.map((r) => r.ctUserId).filter((id) => synced.has(id));
  if (linkedMeanwhile.length) {
    const names = new Map(input.ctUsers.map((u) => [u.ctUserId, `${u.firstName} ${u.lastName}`.trim()]));
    deps.print("The sync linked or created these people while this was open, so nothing you changed for them here was saved or sent to payroll:");
    for (const id of linkedMeanwhile) deps.print(`  ${names.get(id)} (${id})`);
    deps.print("To change a link that's been made: npm run person -- unlink <ID>. For a detail, change it in EH by hand.");
  }
  const decisions = screen.decisions().filter((d) => !synced.has(d.ctUserId));
  const decided = linkChanges(input.pendingLinks, decisions);
  // A saved pair of someone not on the screen (archived) gives way to the person now linked to that EH employee:
  // two rows for one EH employee would block a link (#311). They're held if they come back.
  const shown = new Set(list.rows.map((r) => r.ctUserId));
  const linkedNow = new Set(decisions.flatMap((d) => (d.onList && d.ehEmployeeId !== null ? [d.ehEmployeeId] : [])));
  const displaced = input.pendingLinks.filter((p) => !shown.has(p.ctUserId) && p.ehEmployeeId !== null && linkedNow.has(p.ehEmployeeId)).map((p) => p.ctUserId);
  decided.remove.push(...displaced);
  let undecided = screen.undecided();
  // Asked before anything is written, so a no leaves the list as it was.
  const askIfNobody = deps.beforeDeploy !== undefined && listSizeAfter(input.pendingLinks, decided) === 0;
  // A yes says it for everyone nobody in EH matches (#311). Anyone with a possible match is still held.
  if (askIfNobody) {
    const notFound = new Set(list.rows.filter((r) => r.kind === "newHire").map((r) => r.ctUserId));
    undecided = undecided.filter((id) => !notFound.has(id));
  }
  if (askIfNobody && !(await deps.beforeDeploy!.confirm(emptyListQuestion(undecided.length)))) {
    deps.print("Nothing saved to the Link list, and nothing is live yet. Run the link stage again to add anyone already in EH.");
    await saver.flush();
    sayKept();
    return "unconfirmed";
  }
  const { changes, reconfirmed } =
    deps.baseline && lookup ? await withBaselines(data, decided, lookup, deps.baseline) : { changes: decided, reconfirmed: 0 };
  /** Runs once the list is saved, so a failure here says so rather than looking like nothing was saved. */
  const offer = async () => {
    try {
      await offerLinking({ ...deps, beforeDeploy: deps.beforeDeploy !== undefined }, trialCandidates(input, decisions, lookup, leftOut));
    } catch (err) {
      deps.print(err instanceof Error ? err.message : String(err));
      deps.print("The Link list is as you saved it, but the step after it failed: linking may not have been started or released. Run the link stage again to see.");
    }
  };
  const at = deps.now();
  const sql = pendingLinkSql(changes, at);
  // Saving a pair, changed or not, lets its Can't-link alert post again if it still blocks (#227),
  // and lets the sweep try it again (#229), once its turn comes (#258).
  const pairUserIds = decisions.flatMap((d) => (d.onList && d.ehEmployeeId !== null ? [d.ctUserId] : []));
  const release = pairUserIds.length ? `${clearLinkBlockedSql(pairUserIds, at)}\n${requeueLinksSql(pairUserIds)}` : null;
  const released = `let Can't-link alerts for ${pairUserIds.length} pair${pairUserIds.length === 1 ? "" : "s"} post again and the sweep retry them`;
  // Who the sync must hold (#264). Marked before the Link list changes, and a
  // mark taken off or replaced only after, so a script cut off partway leaves
  // nobody flagged free to be created. Someone not on the screen (archived)
  // keeps what they have.
  const wasDontLink = new Set(data.dontLink);
  const still = new Set([...undecided, ...displaced]);
  const dontLink = new Set(screen.dontLink());
  const mark = saveUnlinkedSql("undecided", [...undecided, ...displaced].filter((id) => !saver.marked.has(id)), at);
  const keepDontLink = saveUnlinkedSql("dont_link", [...dontLink].filter((id) => !wasDontLink.has(id) || saver.maybeMarked.has(id)), at);
  const settled = list.rows.map((r) => r.ctUserId).filter((id) => (saver.maybeMarked.has(id) || wasDontLink.has(id)) && !still.has(id) && !dontLink.has(id));
  const unmark = clearUnlinkedSql(settled);
  const marking = mark || keepDontLink || unmark ? ["record who is undecided or not to be linked"] : [];
  // Last, so a script cut off partway has everyone asked about again (#311).
  const finished = [...(data.listDone ? [] : [setMarkerSql(LINK_LIST_DONE_AT, at)]), ...(saver.used() ? [CLEAR_ANSWERS_SQL] : [])];
  if (finished.length) marking.push("record that the Link list is finished");
  const script = (...statements: (string | null)[]) => [mark, ...statements, unmark, keepDontLink, ...finished].filter((s) => s !== null).join("\n");
  const sayUndecided = () => {
    if (!undecided.length) return;
    const one = undecided.length === 1;
    deps.print(
      `${peopleCount(undecided.length)} ${one ? "was" : "were"} left undecided: on approval ${one ? "they're" : "each is"} held, not created in EH. ` +
        "Run the link stage again to link them or mark them a new hire.",
    );
  };
  if (!sql) {
    deps.print("No changes to the Link list.");
    const statements = script(release);
    const would = [...marking, ...(release ? [released] : [])].join(", and ");
    const rehearsed = statements !== "" && (await writeOrRehearse(deps, statements, would)) === "rehearsed";
    sayUndecided();
    if (rehearsed || deps.rehearsal) return rehearsed ? "rehearsed" : "unchanged";
    await offer();
    return "unchanged";
  }
  const changed = changes.upsert.length - reconfirmed + changes.replaceChoiceOnly.length;
  const parts = [
    ...(changed || !reconfirmed ? [`${changed} link${changed === 1 ? "" : "s"} added or changed`] : []),
    ...(reconfirmed ? [`${reconfirmed} re-confirmed with a Baseline`] : []),
    ...(changes.remove.length ? [`${changes.remove.length} taken off the Link list`] : []),
  ];
  const what = parts.join(", ");
  const wasPair = new Set(input.pendingLinks.flatMap((p) => (p.ehEmployeeId !== null ? [p.ctUserId] : [])));
  // An undecided person tried before and not Held, now a new hire, has nothing
  // else to run them. The daily recheck runs a Held one, and the sweep one never
  // tried: a second job beside either could create them twice.
  const triedNotHeld = new Set(data.employeeMap.flatMap((m) => (m.lastOutcome !== "existing_match" ? [m.ctUserId] : [])));
  const nowNewHire = changes.upsert.flatMap((u) => (u.ehEmployeeId === null ? [u.ctUserId] : []));
  const again = sweepAgainSql([
    ...nowNewHire.filter((id) => wasPair.has(id) || (wasUndecided.has(id) && triedNotHeld.has(id))),
    ...changes.remove.filter((id) => wasPair.has(id) && still.has(id)),
  ]);
  const would = [`save ${what}`, ...marking, ...(release ? [released] : [])].join(", and ");
  if ((await writeOrRehearse(deps, script(sql, again, release), would)) === "rehearsed") {
    sayUndecided();
    return "rehearsed";
  }
  deps.print(`Saved: ${what}.`);
  if (displaced.length) {
    deps.print(
      `${peopleCount(displaced.length)} who ${displaced.length === 1 ? "isn't" : "aren't"} active in Connecteam${displaced.some((id) => input.notIncluded?.has(id)) ? ", or left out of the sync," : ""} had an EH employee you linked to someone else, so ${displaced.length === 1 ? "their link" : "those links"} came off the Link list.`,
    );
  }
  sayUndecided();
  // Someone taken off and left undecided is held instead.
  if (changes.remove.some((id) => !still.has(id))) {
    deps.print("Anyone taken off the list whose pack is already approved syncs as a new hire at their next profile edit. If they're already in EH, link them to the right record before then.");
  }
  await offer();
  return "saved";
}
