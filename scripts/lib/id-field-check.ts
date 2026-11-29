/**
 * The data check on a field picked as the EH External ID (#228, decision 2 of
 * #219): compares the values in the client's Connecteam field with the EH
 * External IDs and EH Employee IDs EH holds, and says which they mostly are.
 * A field holding EH Employee IDs looks right by name ("Employee ID") but
 * would block every link, so it isn't accepted as the External ID.
 *
 * Pure: the caller reads every Connecteam user's value for the field and EH's
 * employee list, one bulk read each. Only counts come out, never a value.
 */
import { payrollIdKey } from "./preflight.js";

export interface IdFieldCounts {
  /** Connecteam users read. */
  people: number;
  /** Of those, how many have a value in the field. */
  filled: number;
  /** Values equal to an EH employee's External ID, as EH compares them. */
  externalIds: number;
  /** Values equal to an EH employee's EH Employee ID, and no External ID. */
  employeeIds: number;
}

export type IdFieldVerdict = "externalIds" | "employeeIds" | "unclear";

export function countIdField(
  values: ReadonlyArray<string | undefined>,
  eh: ReadonlyArray<{ id: unknown; externalId?: unknown }>,
): IdFieldCounts {
  const externalIds = new Set(eh.flatMap((e) => (typeof e.externalId === "string" && e.externalId.trim() !== "" ? [payrollIdKey(e.externalId)] : [])));
  const employeeIds = new Set(eh.map((e) => String(e.id)));
  const filled = values.flatMap((v) => (typeof v === "string" && v.trim() !== "" ? [v.trim()] : []));
  // A value that is some record's External ID counts as one, even if it's also an Employee ID.
  const ext = filled.filter((v) => externalIds.has(payrollIdKey(v))).length;
  const emp = filled.filter((v) => !externalIds.has(payrollIdKey(v)) && employeeIds.has(v)).length;
  return { people: values.length, filled: filled.length, externalIds: ext, employeeIds: emp };
}

/** "Mostly" is more than half of the filled values. Nothing filled is unclear: there's nothing to check. */
export function idFieldVerdict(c: IdFieldCounts): IdFieldVerdict {
  if (c.externalIds * 2 > c.filled) return "externalIds";
  if (c.employeeIds * 2 > c.filled) return "employeeIds";
  return "unclear";
}

/** `12 of 15 people have a value: 10 match an EH External ID, 1 an EH Employee ID, 1 neither.` */
export function idFieldCountsText(c: IdFieldCounts): string {
  if (c.filled === 0) return `None of the ${c.people} Connecteam users has a value in it yet.`;
  const neither = c.filled - c.externalIds - c.employeeIds;
  return (
    `${c.filled} of ${c.people} Connecteam users have a value: ${c.externalIds} match an EH External ID, ` +
    `${c.employeeIds} an EH Employee ID, ${neither} neither.`
  );
}
