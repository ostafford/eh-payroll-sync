/**
 * The link stage's last step (#258, ADR-0018): starting the trial, showing how
 * it went, and releasing the rest. Who may link, and when, is
 * src/sync/linking.ts's to decide; this only asks the admin and moves the
 * state on. Names and ids stay on the admin's screen.
 */
import { pairsWaitingTheirTurn, trialProgress, TRIAL_SIZE, type LinkList } from "../../src/sync/linking.js";
import { releaseLinkingSql, startTrialSql } from "./link-changes.js";

/** One pair the trial could have, as the link stage knows it. */
export interface TrialCandidate {
  ctUserId: number;
  ehEmployeeId: string;
  name: string;
  /** The link step would refuse it, by the preflight's own check. */
  wouldBlock: boolean;
}

export interface LinkTrialDeps {
  readLinking(): Promise<LinkList>;
  confirm(question: string): Promise<boolean>;
  execute(sql: string): Promise<void>;
  print(line: string): void;
  now(): number;
  /** The first-setup run: nothing links until the deploy. */
  beforeDeploy: boolean;
}

const pairs = (n: number) => `${n} confirmed pair${n === 1 ? "" : "s"}`;
const are = (n: number) => (n === 1 ? "is" : "are");

/** The trial's pairs: ones that should link first, in the Link list's order. */
function pickTrial(candidates: readonly TrialCandidate[]): TrialCandidate[] {
  return [...candidates.filter((c) => !c.wouldBlock), ...candidates.filter((c) => c.wouldBlock)].slice(0, TRIAL_SIZE);
}

/**
 * Says where linking is and asks for the next step, if there is one.
 * `candidates` is every pair on the saved Link list the sync would try: not
 * someone archived or left out by the field map, who'd never finish a trial.
 */
export async function offerLinking(deps: LinkTrialDeps, candidates: readonly TrialCandidate[]): Promise<void> {
  const { print } = deps;
  const list = await deps.readLinking();
  const waiting = new Set(pairsWaitingTheirTurn(list));
  const soon = deps.beforeDeploy ? "once the sync is live" : "within a few minutes";
  print("");

  if (list.people.some((p) => p.pending !== null && p.pending.ehEmployeeId === null)) {
    print("People marked as a new hire sync when their onboarding pack is approved, or if Held, at the next daily recheck.");
  }

  if (list.state === "released") {
    const n = list.people.filter((p) => p.pending !== null && p.pending.ehEmployeeId !== null && p.record?.linkedAt == null).length;
    if (n) print(`${pairs(n)} link${n === 1 ? "s" : ""} ${soon}, approved or not.`);
    return;
  }

  if (list.state === "trial") {
    const { linked, blocked, waiting: left } = trialProgress(list);
    print(`Trial: ${linked} linked, ${blocked} couldn't link, ${left} still to link.`);
    if (blocked) print("  The Can't-link alert in the admin channel says why. It doesn't stop you releasing the rest.");
    print(`${waiting.size} more confirmed pair${waiting.size === 1 ? "" : "s"} ${are(waiting.size)} waiting for the release.`);
    if (linked) print("Check the trial's EH records first, if you took a snapshot of them: npm run eh-diff -- diff");
    if (!(await deps.confirm("Release the rest? Every other confirmed pair links, now and in later saves."))) {
      print("Still paused: only the trial pairs can link. Run the link stage again to release the rest.");
      return;
    }
    await deps.execute(releaseLinkingSql(deps.now()));
    print(`Released: the rest link ${soon}.`);
    return;
  }

  if (waiting.size === 0) return;
  print(`${pairs(waiting.size)} ${are(waiting.size)} waiting to link. None links until you start.`);
  const trial = pickTrial(candidates.filter((c) => waiting.has(c.ctUserId)));
  if (trial.length === 0) {
    print("There's nothing to start: none of them can link now (archived in Connecteam, or left out of the sync by the field map).");
    return;
  }
  const all = waiting.size <= TRIAL_SIZE;
  print(all ? "Starting links them all:" : `The trial links ${trial.length === 1 ? "this one" : `these ${trial.length}`} first, then pauses until you release the rest:`);
  for (const c of trial) print(`  ${c.name} -> EH ${c.ehEmployeeId}${c.wouldBlock ? "  (the link would be blocked)" : ""}`);
  print("To check afterwards that only the External ID changed, answer no, take a snapshot of their EH records, then run the link stage again:");
  print(`  npm run eh-diff -- snapshot ${trial.map((c) => c.ehEmployeeId).join(" ")}`);
  if (!(await deps.confirm(all ? "Start linking now?" : "Start the trial now?"))) {
    print("Not started: none of them links until you run the link stage again and start it.");
    return;
  }
  await deps.execute(all ? releaseLinkingSql(deps.now()) : startTrialSql(trial.map((c) => c.ctUserId), deps.now()));
  print(
    all
      ? `Started: they link ${soon}.`
      : `Started: the trial links ${soon}. A message in the admin channel says when it's finished; then run the link stage again to release the rest.`,
  );
}
