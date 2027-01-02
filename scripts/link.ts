/**
 * `npm run link`
 *
 * The wizard's link stage (#154): one full-screen list of every active
 * Connecteam user not yet synced, matched against Employment Hero, where the
 * admin confirms who is which Pre-existing employee. On confirm it writes the
 * changed `pending_link` rows through the built config (`wrangler d1 execute`).
 * No file is written: names and emails stay on screen.
 *
 * Needs a terminal (it reads single keys). Not in one, it prints the list and
 * writes nothing. Colour only on a terminal, and never with NO_COLOR set.
 *
 * `-- --data-file <path>` rehearses against saved data (the stage's input,
 * e.g. test/fixtures/link-stage-data.json): no API key, no network, and
 * nothing written.
 *
 * `-- --before-deploy` is the wizard's first-setup run (ADR-0012): an empty
 * Link list goes through only once the admin confirms nobody is already in EH.
 *
 * Exits 3 when the Link list wasn't saved (cancelled, not confirmed, or no terminal),
 * so the wizard stops before the deploy.
 *
 * Each pair's details are compared from the bulk lists already fetched
 * (#224): every Connecteam user's pack goes through the field map in memory
 * and is compared with EH's full record. The one per-person call is EH's
 * super fund list, read only for someone the bulk list shows no fund for,
 * as it leaves out a fund with no USI (#236); one that can't be read leaves
 * that person's Super fund out of the comparison. TFN and
 * date of birth are read in memory only for that comparison: they're never
 * shown, logged or stored. Only the names of the details that differ reach
 * the screen, and only fingerprints reach D1.
 *
 * Enter or `e` on a linked pair opens its Edit pop-up (#225): its EH
 * External ID, and Keep EH's / Use Connecteam's for each differing detail.
 * On save each pair's Baseline is taken with those picks (#230); a stored
 * one is kept unless the admin picked in that pair's pop-up, and a kept pair
 * saved before Baselines gets one (re-confirmed). To review lists only the
 * rows needing a decision; Tab shows everyone.
 *
 * When EH's External ID differs from the Payroll ID, the pop-up offers
 * Link and replace External ID (#226) if a Pre-create check key (email, TFN,
 * name + date of birth) agrees, compared in memory and shown by name only;
 * else it says which checks fail and offers leave blocked / don't link / pick another.
 * The choice is stored with the EH External ID shown, and the link replaces
 * it only if EH still holds that value. The field map's EH
 * Employee ID hint, when set, only suggests links or confirms one.
 *
 * After a save it offers the next step of linking (#258, ADR-0018): start the
 * trial, or release the rest. A no changes nothing, and nobody links until a yes.
 *
 * Anyone flagged and saved without a decision is recorded by id, and the sync
 * holds them on approval instead of creating them (#264). That includes anyone
 * nobody in EH matches, until the admin says they're new, and close names are
 * only suggested (#311). Once the stage is finished, someone who joins later
 * syncs on approval without being asked about.
 *
 * Each answer is saved as it's given (#311), and none takes effect until the
 * stage is finished: stop with Ctrl-C and the next run carries on from there.
 *
 * Each load step's time is printed to stderr, so a slow run measures itself.
 *
 * It first rebuilds wrangler.deploy.json and checks it against the
 * live Worker, if there is one yet (`npm run deploy:config -- --check-live
 * --allow-missing-secrets`: it needs the database, not the Worker's secrets),
 * so it never reads or writes a database other than the live one.
 *
 * Env (from .dev.vars or the shell): CT_API_KEY, EH_API_KEY, EH_BUSINESS_ID,
 * CT_ONBOARDING_PACK_ID, BASELINE_KEY, FIELD_MAP_CLIENT (optional). A
 * rehearsal without BASELINE_KEY takes no Baselines.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { ConnecteamClient } from "../src/connecteam/client.js";
import { EhPayrollClient } from "../src/eh/client.js";
import { loadFieldMap } from "../src/mapping/loader.js";
import { baselineKeyId } from "../src/sync/baseline.js";
import { LINK_LIST_SQL, NOT_INCLUDED_SQL, parseLinkList } from "../src/sync/linking.js";
import { readSuperFunds, type EhSuperFundsRead } from "./lib/link-details.js";
import type { UnlinkedDecision } from "./lib/link-changes.js";
import type { LinkStageData, LinkStageMapRow } from "./lib/link-input.js";
import { linkListInput } from "./lib/link-input.js";
import { LINK_ANSWERS_SQL, parseLinkAnswers } from "./lib/link-answers.js";
import { buildLinkList, type LinkPendingRow } from "./lib/link-list.js";
import { createLinkScreen, linkScreenPeople } from "./lib/link-screen.js";
import { driveLinkScreen, terminalBackground } from "./lib/link-terminal.js";
import { runLinkStage, stepTimes } from "./lib/link-stage.js";
import { checkDeployConfig, d1, d1Script, d1ScriptInBackground } from "./lib/remote-d1.js";

// --- env -----------------------------------------------------------------

function loadDevVars(): void {
  try {
    const path = fileURLToPath(new URL("../.dev.vars", import.meta.url));
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq === -1) continue;
      const k = t.slice(0, eq).trim();
      if (!(k in process.env)) process.env[k] = t.slice(eq + 1).trim().replace(/\r$/, "");
    }
  } catch {
    /* no .dev.vars - rely on the shell env */
  }
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set (in .dev.vars or the shell)`);
  return v;
}

// --- D1, through the built config ------------------------------------------

const MAP_SQL = "SELECT ct_user_id AS ctUserId, eh_employee_id AS ehEmployeeId, last_outcome AS lastOutcome, external_id AS externalId FROM employee_map";
/** Everyone in EH through the sync. */
const SYNCED_SQL = "SELECT ct_user_id AS ctUserId FROM employee_map WHERE eh_employee_id IS NOT NULL";
/** A stored Baseline's key id only: a pair counts as having one only under this BASELINE_KEY (#230). */
const PENDING_SQL =
  "SELECT ct_user_id AS ctUserId, eh_employee_id AS ehEmployeeId, confirmed_at AS confirmedAt, external_id_to_replace AS externalIdToReplace, " +
  "json_extract(baseline, '$.keyId') AS baselineKeyId FROM pending_link";
/** Who an earlier save flagged and left unlinked (#264). */
const UNLINKED_SQL = "SELECT ct_user_id AS ctUserId, decision FROM unlinked_user";
/** What an unfinished run saved, and whether the list was ever finished (#311). */
const readAnswers = () => onUpdatedDatabase(() => parseLinkAnswers(d1(LINK_ANSWERS_SQL)));
/** Each person's latest existing_match row: the Pre-create check's candidates (not their latest row of any kind). */
const HELD_SQL =
  "SELECT ct_user_id AS ctUserId, detail FROM sync_log WHERE id IN " +
  "(SELECT MAX(id) FROM sync_log WHERE outcome = 'existing_match' GROUP BY ct_user_id)";

/** Runs a read that needs this version's tables, saying what to do when the database is from before it. */
function onUpdatedDatabase<T>(read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (!/no such table: (link_trial|archived_user|unlinked_user|link_answer|not_included|unlinked_from)/.test(String(err))) throw err;
    throw new Error("The database is from before this version. Update the deployment first (./scripts/update.sh), then run the link stage again.");
  }
}

function unlinkedUsers(): Pick<LinkStageData, "undecided" | "dontLink"> {
  const rows = onUpdatedDatabase(() => d1(UNLINKED_SQL) as { ctUserId: number; decision: UnlinkedDecision }[]);
  const of = (decision: UnlinkedDecision) => rows.filter((r) => r.decision === decision).map((r) => r.ctUserId);
  return { undecided: of("undecided"), dontLink: of("dont_link") };
}

/** The `pending_link` rows; one whose Baseline was made under another BASELINE_KEY counts as having none, so this run takes it again. */
async function pendingLinks(): Promise<LinkPendingRow[]> {
  const keyId = process.env.BASELINE_KEY ? await baselineKeyId(process.env.BASELINE_KEY) : null;
  type Row = { ctUserId: number; ehEmployeeId: string | null; confirmedAt: number | null; externalIdToReplace: string | null; baselineKeyId: string | null };
  return (d1(PENDING_SQL) as Row[]).map(({ baselineKeyId: stored, confirmedAt, externalIdToReplace, ...p }) => ({
    ...p,
    hasBaseline: stored !== null && stored === keyId,
    ...(confirmedAt === null ? {} : { confirmedAt }),
    ...(externalIdToReplace ? { externalIdToReplace } : {}),
  }));
}

// --- APIs ------------------------------------------------------------------

async function listEhEmployees(businessId: string, apiKey: string): Promise<Record<string, unknown>[]> {
  const list = await new EhPayrollClient({ businessId, apiKey }).listEmployees();
  // Status only: a response body can echo an employee's details back.
  if (list.outcome !== "ok") throw new Error(`Employment Hero employee list -> ${list.status === null ? "no response" : `HTTP ${list.status}`}`);
  // Whole records, in memory only: the Baseline step compares them with each
  // pack (#230). Nothing from them is printed or written but field names.
  return list.data;
}

/** EH super fund lists read at once (#236): a few, to stay well inside EH's rate limit. */
const SUPER_FUND_READS = 4;

/**
 * EH's super funds for each employee the bulk list shows none for (#236),
 * when the field map maps a super fund. A failed read is counted, never
 * shown: that person's Super fund is left out of the comparison.
 */
async function readEhSuperFunds(ehEmployees: readonly Record<string, unknown>[], businessId: string, apiKey: string): Promise<EhSuperFundsRead[]> {
  const eh = new EhPayrollClient({ businessId, apiKey });
  let failed = 0;
  const read = await readSuperFunds(
    ehEmployees,
    async (id) => {
      const r = await eh.listSuperFunds(id);
      if (r.outcome === "ok") return r.data;
      failed++;
      return null;
    },
    SUPER_FUND_READS,
  );
  if (failed) process.stderr.write(`EH super funds: ${failed} couldn't be read, so their Super fund isn't compared (kept as EH's).\n`);
  return read;
}

/** Where the Payroll ID comes from, and the EH Employee ID hint when the map sets one (#226). */
function identityOf(map: ReturnType<typeof loadFieldMap>): Pick<LinkStageData, "payrollIdFrom" | "ehEmployeeIdHint"> {
  const hint = map.identity.ehEmployeeIdHint;
  return { payrollIdFrom: map.identity.externalIdFrom, ...(hint ? { ehEmployeeIdHint: { customFieldId: hint.customFieldId } } : {}) };
}

/** Runs one load step, adding how long it took to `times`. */
async function timed<T>(times: Array<[string, number]>, label: string, step: () => Promise<T> | T): Promise<T> {
  const start = Date.now();
  try {
    return await step();
  } finally {
    times.push([label, Date.now() - start]);
  }
}

async function loadLive(): Promise<LinkStageData> {
  const ct = new ConnecteamClient({ apiKey: need("CT_API_KEY") });
  process.stderr.write("Reading Connecteam users, Employment Hero employees and the sync's records...\n");
  const times: Array<[string, number]> = [];
  const { users, assignments } = await timed(times, "Connecteam users", async () => {
    const users = await ct.listUsers();
    if (users.outcome !== "ok") throw new Error(`Connecteam users -> ${users.status} ${users.detail}`);
    const assignments = await ct.listAssignments(Number(need("CT_ONBOARDING_PACK_ID")));
    if (assignments.outcome !== "ok") throw new Error(`Connecteam onboarding assignments -> ${assignments.status} ${assignments.detail}`);
    return { users: users.data, assignments: assignments.data };
  });
  const ehEmployees = await timed(times, "EH employees", () => listEhEmployees(need("EH_BUSINESS_ID"), need("EH_API_KEY")));
  const fieldMap = loadFieldMap(process.env.FIELD_MAP_CLIENT);
  const ehSuperFunds = fieldMap.rules?.super
    ? await timed(times, "EH super funds", () => readEhSuperFunds(ehEmployees, need("EH_BUSINESS_ID"), need("EH_API_KEY")))
    : undefined;
  const records = await timed(times, "records", async () => ({
    employeeMap: (d1(MAP_SQL) as LinkStageMapRow[]).map((m) => ({ ...m, ehEmployeeId: m.ehEmployeeId === null ? null : String(m.ehEmployeeId) })),
    pendingLinks: await pendingLinks(),
    ...unlinkedUsers(),
    notIncluded: onUpdatedDatabase(() => d1(NOT_INCLUDED_SQL) as { ct_user_id: number }[]).map((r) => r.ct_user_id),
    ...readAnswers(),
    heldDetails: d1(HELD_SQL) as LinkStageData["heldDetails"],
  }));
  // Each step's time, so a slow run on a big client measures itself (#224).
  process.stderr.write(`${stepTimes(times)}\n`);
  return {
    ctUsers: users,
    ehEmployees,
    assignments,
    ...records,
    ...(ehSuperFunds ? { ehSuperFunds } : {}),
    ...identityOf(fieldMap),
  };
}

// --- main --------------------------------------------------------------

function dataFile(argv: string[]): string | undefined {
  const i = argv.indexOf("--data-file");
  return i === -1 ? undefined : argv[i + 1];
}

/** Exit code for "nothing saved": the wizard stops before the deploy. */
const NOTHING_SAVED = 3;

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`\n${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  loadDevVars();
  const file = dataFile(process.argv);
  if (!file) checkDeployConfig(["--allow-missing-secrets"]);
  const load = async (): Promise<LinkStageData> => (file ? (JSON.parse(readFileSync(file, "utf8")) as LinkStageData) : loadLive());

  if (!(process.stdin.isTTY && process.stdout.isTTY)) {
    const data = await load();
    const input = linkListInput(data);
    const screen = createLinkScreen(buildLinkList(input), linkScreenPeople(input), { payrollIdFrom: data.payrollIdFrom });
    console.log(screen.table({ columns: 160, color: false }).join("\n"));
    console.error("\nThe link stage needs a terminal (it reads single keys): nothing was saved.");
    process.exit(NOTHING_SAVED);
  }

  const outcome = await runLinkStage({
    load,
    drive: (screen, answered) => {
      const background = terminalBackground(process.env.COLORFGBG);
      return driveLinkScreen(screen, { stdin: process.stdin, stdout: process.stdout, color: !process.env.NO_COLOR, ...(background ? { background } : {}) }, answered);
    },
    execute: async (sql) => d1Script(sql),
    executeInBackground: d1ScriptInBackground,
    readSynced: async () => (d1(SYNCED_SQL) as { ctUserId: number }[]).map((r) => r.ctUserId),
    readLinking: async () => onUpdatedDatabase(() => parseLinkList(d1(LINK_LIST_SQL))),
    confirm,
    print: (line) => console.log(line),
    now: () => Date.now(),
    rehearsal: file !== undefined,
    ...(process.argv.includes("--before-deploy") ? { beforeDeploy: { confirm } } : {}),
    // Live, a missing key stops here; a rehearsal without one takes no Baselines.
    ...(file && !process.env.BASELINE_KEY
      ? {}
      : { baseline: { secret: need("BASELINE_KEY"), fieldMap: loadFieldMap(process.env.FIELD_MAP_CLIENT) } }),
  });
  if (outcome === "cancelled" || outcome === "unconfirmed") process.exit(NOTHING_SAVED);
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
