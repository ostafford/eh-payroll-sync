/**
 * Changing one person after the Link list is done (#312, ADR-0021): unlink
 * them, leave them out of the sync, or include them again. The script supplies
 * the I/O. Names are only ever on the admin's screen: the database gets ids,
 * the choice and times (ADR-0001).
 */
import { leftOutBy, type ConnecteamUser as MappingUser } from "../../src/mapping/apply.js";
import type { ConnecteamUser } from "../../src/connecteam/types.js";
import type { FieldMap } from "../../src/mapping/schema.js";
import { NOT_INCLUDED_REASON, leftOutLabel } from "../../src/status/roster.js";
import { markerKey as addressWriteKey } from "../../src/sync/address.js";
import { NOT_INCLUDED_SQL, linkPutKey, linkReplacedKey } from "../../src/sync/linking.js";
import { unlinkedDetail } from "../../src/sync/precheck.js";
import { PART_FILLED_PREFIX } from "../../src/sync/waiting.js";
import { sqlText } from "./link-changes.js";

// --- what's stored ---------------------------------------------------------

/** What the sync has stored about one person. */
export interface PersonRecord {
  /** The EH employee they're in the sync as, or null. */
  ehEmployeeId: string | null;
  /** The Payroll ID the sync matches them by, or null before their first sync. */
  externalId: string | null;
  /** The EH employee the admin unlinked them from, while that's undecided. */
  unlinkedFrom: string | null;
  notIncluded: boolean;
  /** They're on the Link list again since they were unlinked. */
  decided: boolean;
  /** When a write that could have left their address blank in EH began, or 0 (ADR-0009). */
  addressWriteAt: number;
  /** Linking them replaced another External ID (#226). */
  replacedExternalId: boolean;
}

export const personSql = (ctUserId: number): string => `
WITH p AS (SELECT ${ctUserId} AS id)
SELECT
  m.eh_employee_id AS ehEmployeeId,
  m.external_id AS externalId,
  (SELECT eh_employee_id FROM unlinked_from WHERE ct_user_id = p.id) AS unlinkedFrom,
  p.id IN (${NOT_INCLUDED_SQL}) AS notIncluded,
  EXISTS (SELECT 1 FROM pending_link l JOIN unlinked_from u ON u.ct_user_id = l.ct_user_id WHERE l.ct_user_id = p.id AND l.confirmed_at >= u.unlinked_at) AS decided,
  COALESCE((SELECT num FROM sync_meta WHERE key = '${addressWriteKey(ctUserId)}'), 0) AS addressWriteAt,
  COALESCE((SELECT num FROM sync_meta WHERE key = '${linkReplacedKey(ctUserId, "")}' || m.eh_employee_id), 0) > 0 AS replacedExternalId
FROM p LEFT JOIN employee_map m ON m.ct_user_id = p.id`;

export function parsePerson(rows: readonly unknown[]): PersonRecord {
  const r = (rows[0] ?? {}) as Record<string, unknown>;
  const id = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    ehEmployeeId: id(r.ehEmployeeId),
    externalId: id(r.externalId),
    unlinkedFrom: id(r.unlinkedFrom),
    notIncluded: Boolean(r.notIncluded),
    decided: Boolean(r.decided),
    addressWriteAt: Number(r.addressWriteAt ?? 0),
    replacedExternalId: Boolean(r.replacedExternalId),
  };
}

/** Everyone left out one by one, or unlinked and not decided on since. */
export const CHOICES_SQL = `SELECT ct_user_id AS ctUserId, NULL AS unlinkedFrom FROM not_included WHERE ended_at IS NULL UNION ALL SELECT ct_user_id, eh_employee_id FROM unlinked_from ORDER BY 1`;

/**
 * Takes the link off (#312). `unlinked_from` goes first: from then on no job
 * sends anything for them, so a script cut off partway leaves them held, and
 * running it again finishes it. Each later statement needs that row, and it's
 * only written while they're still on the EH employee the admin saw.
 * `addressWriteAt` is the marker the admin was told of: a newer one stays.
 * One statement a line, as `d1Script` sends them.
 */
export function unlinkSql(ctUserId: number, ehEmployeeId: string, addressWriteAt: number, at: number): string {
  const eh = sqlText(ehEmployeeId);
  const markers = [linkPutKey(ctUserId, ehEmployeeId), linkReplacedKey(ctUserId, ehEmployeeId), `${PART_FILLED_PREFIX}${ctUserId}`];
  const unlinked = `EXISTS (SELECT 1 FROM unlinked_from WHERE ct_user_id = ${ctUserId} AND eh_employee_id = ${eh})`;
  return [
    `INSERT INTO unlinked_from (ct_user_id, eh_employee_id, unlinked_at) SELECT ct_user_id, eh_employee_id, ${at} FROM employee_map ` +
      `WHERE ct_user_id = ${ctUserId} AND eh_employee_id = ${eh} ON CONFLICT(ct_user_id) DO UPDATE SET eh_employee_id = excluded.eh_employee_id, unlinked_at = excluded.unlinked_at;`,
    // So the link stage asks about them again, with everyone in EH they could be.
    `INSERT INTO unlinked_user (ct_user_id, decision, saved_at) SELECT ${ctUserId}, 'undecided', ${at} WHERE ${unlinked} ` +
      "ON CONFLICT(ct_user_id) DO UPDATE SET decision = excluded.decision, saved_at = excluded.saved_at;",
    `DELETE FROM pending_link WHERE ct_user_id = ${ctUserId} AND ${unlinked};`,
    // The markers of the link that's gone, or the next one's notice would speak of it.
    `UPDATE sync_meta SET num = 0, updated_at = ${at} WHERE key IN (${markers.map(sqlText).join(", ")}) AND ${unlinked};`,
    `UPDATE sync_meta SET num = 0, updated_at = ${at} WHERE key = ${sqlText(addressWriteKey(ctUserId))} AND num = ${addressWriteAt} AND ${unlinked};`,
    `INSERT INTO sync_log (ct_user_id, at, outcome, detail) SELECT ${ctUserId}, ${at}, 'existing_match', ${sqlText(unlinkedDetail(ehEmployeeId))} WHERE ${unlinked};`,
    "UPDATE employee_map SET eh_employee_id = NULL, external_id = NULL, linked_at = NULL, baseline = NULL, last_payload_hash = NULL, last_synced_ts = NULL, " +
      `failure_cycle_count = 0, last_outcome = 'existing_match', updated_at = ${at} WHERE ct_user_id = ${ctUserId} AND ${unlinked};`,
  ].join("\n");
}

export const leaveOutSql = (ctUserId: number, at: number): string =>
  `INSERT INTO not_included (ct_user_id, saved_at, ended_at) VALUES (${ctUserId}, ${at}, NULL) ON CONFLICT(ct_user_id) DO UPDATE SET saved_at = excluded.saved_at, ended_at = NULL;`;

/** The next sweep queues them once, so what they changed meanwhile is sent. A part-filled wait starts again, as they may have filled it in. */
export const includeSql = (ctUserId: number, at: number): string =>
  `UPDATE sync_meta SET num = ${at}, updated_at = ${at} WHERE key = ${sqlText(`${PART_FILLED_PREFIX}${ctUserId}`)} AND num > 0;\n` +
  `UPDATE not_included SET ended_at = ${at} WHERE ct_user_id = ${ctUserId} AND ended_at IS NULL;`;

// --- the script's steps ------------------------------------------------------

export interface PersonDeps {
  /** Every active Connecteam user. */
  users(): Promise<readonly ConnecteamUser[]>;
  query(sql: string): Promise<unknown[]>;
  /** Runs a one-statement-per-line script. */
  execute(sql: string): Promise<void>;
  /** One EH employee, or null when EH has none. Throws when EH can't be read. */
  ehEmployee(id: string): Promise<Record<string, unknown> | null>;
  confirm(question: string): Promise<boolean>;
  print(line: string): void;
  now(): number;
  fieldMap: FieldMap;
}

export const USAGE = `Usage:
  npm run person                          who is left out of the sync, and who is unlinked
  npm run person -- unlink <who>          take someone's link to EH off
  npm run person -- leave-out <who>       leave one person out of the sync
  npm run person -- include <who>         undo leave-out
<who> is a Connecteam user ID, or part of a name.`;

/** A job that started before this could still be putting an address back (ADR-0009). */
const ADDRESS_WRITE_MS = 60_000;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const nameOf = (first: unknown, last: unknown) =>
  [first, last].filter((s) => typeof s === "string").join(" ").replace(CONTROL, "").trim();
const label = (ctUserId: number, u?: ConnecteamUser) => `${(u && nameOf(u.firstName, u.lastName)) || "Someone not active in Connecteam"} (${ctUserId})`;

/** Runs one command. False: nothing was done. */
export async function runPerson(args: readonly string[], deps: PersonDeps): Promise<boolean> {
  const [command, ...rest] = args;
  const who = rest.join(" ").trim();
  if (command === undefined) return listChoices(deps);
  const steps = { unlink, "leave-out": leaveOut, include };
  if (!Object.hasOwn(steps, command) || !who) {
    deps.print(USAGE);
    return false;
  }
  const users = await deps.users();
  const person = findPerson(users, who, deps);
  return person ? steps[command as keyof typeof steps](person, deps) : false;
}

interface Found {
  ctUserId: number;
  name: string;
  user: ConnecteamUser | undefined;
}

function findPerson(users: readonly ConnecteamUser[], who: string, { print }: PersonDeps): Found | null {
  const found = (ctUserId: number, user?: ConnecteamUser): Found => ({ ctUserId, name: label(ctUserId, user), user });
  // An id also finds someone archived: a wrong link can outlast them.
  if (/^\d+$/.test(who)) {
    const id = Number(who);
    if (Number.isSafeInteger(id) && id > 0) return found(id, users.find((u) => u.userId === id));
  }
  const wanted = who.toLowerCase();
  const matches = users.filter((u) => nameOf(u.firstName, u.lastName).toLowerCase().includes(wanted));
  if (matches.length === 1) return found(matches[0]!.userId, matches[0]);
  print(matches.length ? `${matches.length} people match. Run it again with the ID of the right one:` : "Nobody active in Connecteam has that name.");
  for (const u of matches) print(`  ${label(u.userId, u)}`);
  return null;
}

/** Why the field map leaves them out ("Employee Status: Volunteer"), or null. */
function fieldMapReason(user: ConnecteamUser | undefined, map: FieldMap): string | null {
  const by = user && leftOutBy(user as unknown as MappingUser, map);
  return by ? leftOutLabel(by, map.rules?.exclude) : null;
}

async function listChoices(deps: PersonDeps): Promise<boolean> {
  const { print, fieldMap } = deps;
  const users = await deps.users();
  const byId = new Map(users.map((u) => [u.userId, u]));
  const rows = ((await deps.query(CHOICES_SQL)) as { ctUserId: number; unlinkedFrom: string | null }[]).map((r) => ({ ...r, name: label(r.ctUserId, byId.get(r.ctUserId)) }));
  const chosen = rows.filter((r) => r.unlinkedFrom === null);
  const byMap = users.flatMap((u) => {
    const why = fieldMapReason(u, fieldMap);
    return why ? [`  ${label(u.userId, u)}   ${why}`] : [];
  });
  print("Left out of the sync:");
  for (const r of chosen) print(`  ${r.name}   ${NOT_INCLUDED_REASON}`);
  for (const line of byMap) print(line);
  if (chosen.length + byMap.length === 0) print("  nobody");
  print("Unlinked, and held until you link them again or mark them a new hire in the link stage:");
  const unlinked = rows.filter((r) => r.unlinkedFrom !== null);
  for (const r of unlinked) print(`  ${r.name}   was linked to EH employee ${r.unlinkedFrom}`);
  if (unlinked.length === 0) print("  nobody");
  return true;
}

const LINK_STAGE = "./scripts/setup-wizard.sh --stage link";

async function unlink({ ctUserId, name }: Found, deps: PersonDeps): Promise<boolean> {
  const { print } = deps;
  const record = parsePerson(await deps.query(personSql(ctUserId)));
  // Unlinked already, or cut off partway: finish it, and say again what's left to do.
  const from = record.ehEmployeeId ?? record.unlinkedFrom;
  if (from === null) {
    print(`${name} isn't linked to anyone in EH. If they're on the Link list, change that in the link stage: ${LINK_STAGE}`);
    return false;
  }
  const addressBusy = (r: PersonRecord) => {
    const busy = r.addressWriteAt > deps.now() - ADDRESS_WRITE_MS;
    if (busy) print(`The sync is changing ${name}'s address in EH right now. Nothing was changed: try again in a minute.`);
    return busy;
  };
  if (addressBusy(record)) return false;
  const payrollId = record.externalId ?? String(ctUserId);
  const eh = await deps.ehEmployee(from);
  if (record.ehEmployeeId !== null) {
    print(`${name} is linked to EH employee ${from}${eh ? `, ${nameOf(eh.firstName, eh.surname)}` : ", who is no longer in EH"}.`);
    print("Unlinking stops everything the sync does for them. Nothing in EH is changed, and nobody is created.");
    if (!(await deps.confirm("Unlink them?"))) {
      print("Nothing was changed.");
      return false;
    }
    // Read again: the question may have been open a while.
    const { addressWriteAt } = parsePerson(await deps.query(personSql(ctUserId)));
    if (addressBusy({ ...record, addressWriteAt })) return false;
    await deps.execute(unlinkSql(ctUserId, from, addressWriteAt, deps.now()));
    const now = parsePerson(await deps.query(personSql(ctUserId)));
    if (now.ehEmployeeId !== null || now.unlinkedFrom !== from) {
      print("They weren't unlinked: their link changed meanwhile. Run it again.");
      return false;
    }
    print(`Unlinked. Nothing syncs for ${name} until you decide.`);
    if (addressWriteAt > 0) print(`! Check EH employee ${from}'s address: the last change to it may not have finished.`);
  } else {
    print(`${name} is already unlinked from EH employee ${from}.`);
    if (record.decided) {
      print(`You've decided on them in the link stage since. To change that, run it again: ${LINK_STAGE}`);
      return true;
    }
    // One cut off partway is finished; otherwise this changes nothing.
    await deps.execute(unlinkSql(ctUserId, from, record.addressWriteAt, deps.now()));
  }
  // Someone re-run has no Payroll ID stored any more: then only the CT User ID can be told to be the sync's own.
  await payrollIdStep({ from, payrollId, fromField: payrollId !== String(ctUserId), replaced: record.replacedExternalId, eh }, deps);
  print(`Next: run ${LINK_STAGE} and link them to the right EH employee, or mark them a new hire. To undo this, link them to EH employee ${from} again.`);
  print("If they change anything in Connecteam before then, the link stage shows what differs.");
  return true;
}

/** The sync can't clear a field in EH safely (ADR-0009), so the admin does, and this checks. */
async function payrollIdStep(
  step: { from: string; payrollId: string; fromField: boolean; replaced: boolean; eh: Record<string, unknown> | null },
  deps: PersonDeps,
): Promise<void> {
  const { from, payrollId } = step;
  const { print } = deps;
  const holds = (eh: Record<string, unknown> | null) => eh !== null && String(eh.externalId ?? "").trim() === payrollId;
  if (!holds(step.eh)) return;
  if (step.fromField) {
    print(`Leave EH employee ${from}'s External ID as it is: it's your own, copied from a Connecteam field. If it's the wrong one for this person, correct that field in Connecteam.`);
    return;
  }
  print(`Now open EH employee ${from} in Employment Hero, and under General settings clear the External ID (${payrollId}).`);
  if (step.replaced) print("When they were linked, it replaced an External ID that was there before. If another system uses that one, put it back instead.");
  print("If you'll link them to this same EH employee again, leave it.");
  while (await deps.confirm("Have you cleared it? Yes checks it; no leaves it for now.")) {
    if (!holds(await deps.ehEmployee(from))) {
      print("It's gone.");
      return;
    }
    print("EH still has it.");
  }
  print(`While EH employee ${from} has it, this person can't be linked to anyone else or created, and nobody else can be linked to that EH employee.`);
}

async function leaveOut({ ctUserId, name, user }: Found, deps: PersonDeps): Promise<boolean> {
  const { print } = deps;
  const why = fieldMapReason(user, deps.fieldMap);
  const record = parsePerson(await deps.query(personSql(ctUserId)));
  if (record.notIncluded) {
    print(`${name} is already left out.`);
    return true;
  }
  if (why) print(`${name} is already left out by ${why}. This keeps them out if that changes.`);
  if (record.ehEmployeeId !== null) print(`They stay in EH as employee ${record.ehEmployeeId}, as they are now. What they change in Connecteam won't reach payroll.`);
  else print("They won't be created in EH.");
  if (!(await deps.confirm(`Leave ${name} out of the sync until you include them again?`))) {
    print("Nothing was changed.");
    return false;
  }
  await deps.execute(leaveOutSql(ctUserId, deps.now()));
  print(`Left out. To undo it: npm run person -- include ${ctUserId}`);
  return true;
}

async function include({ ctUserId, name, user }: Found, deps: PersonDeps): Promise<boolean> {
  const { print } = deps;
  const why = fieldMapReason(user, deps.fieldMap);
  const record = parsePerson(await deps.query(personSql(ctUserId)));
  if (!record.notIncluded) {
    print(why ? `${name} is left out by ${why}. Change that in Connecteam to include them.` : `${name} isn't left out.`);
    return false;
  }
  if (!(await deps.confirm(`Include ${name} in the sync again?`))) {
    print("Nothing was changed.");
    return false;
  }
  await deps.execute(includeSql(ctUserId, deps.now()));
  print(`${name} is included again.`);
  if (why) print(`They're still left out by ${why}, until that changes in Connecteam.`);
  else if (record.unlinkedFrom !== null) print(`They're still unlinked: decide on them in the link stage, ${LINK_STAGE}`);
  else if (record.ehEmployeeId !== null) print("Anything they changed in Connecteam meanwhile is sent within a few minutes.");
  else print("They sync as anyone else would: once their link's turn comes, or once their onboarding pack is approved.");
  return true;
}
