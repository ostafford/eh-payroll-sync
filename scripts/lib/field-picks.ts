/**
 * `clients/<client>/field-picks.json`: which Connecteam custom field the human
 * chose for each field the sync needs, by FieldSpec name and field ID (#112).
 * field-check, create-fields and discover read it before matching by name.
 *
 *   { "Claim tax-free threshold?": { "id": 43566219, "options": { "Yes, claim tax free threshold": "yes", "TBC": null } },
 *     "Title": { "skip": true }, "BSB": { "create": true } }
 *
 * `create` is a choice still waiting on create-fields, which replaces it with
 * the new field's ID. The EH External ID row's skip may keep a field as the
 * EH Employee ID hint (#228): `{ "skip": true, "hint": 42920893 }`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FieldPick, FieldPicks } from "./field-resolve.js";
import { EXTERNAL_ID_ROW, FIELD_SPEC, LEGACY_EXTERNAL_ID_ROW, requiredForSync } from "./field-spec.js";

export const fieldPicksPath = (client: string): string =>
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "clients", client, "field-picks.json");

/** No file yet = no picks. A malformed file stops the run rather than being half-read. */
export function loadFieldPicks(path: string): FieldPicks {
  if (!existsSync(path)) return {};
  return parseFieldPicks(JSON.parse(readFileSync(path, "utf8")), path);
}

/** Everything a pick may hold. Anything else in the file is dropped. */
const PICK_KEYS = Object.keys({
  id: true, options: true, exclude: true, skip: true, hint: true, create: true, profile: true,
} satisfies Record<KeyOfEach<FieldPick>, true>);
/** A key of any kind of pick, so a new one has to be listed above. */
type KeyOfEach<T> = T extends unknown ? keyof T : never;

/** Checks the picks, naming `path` in what it throws. */
export function parseFieldPicks(raw: any, path: string): FieldPicks {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${path}: expected an object of { "<field>": { "id": <number> } }`);
  // Saved before the row was renamed (#228): read under its new name, and saved so on the next change.
  if (LEGACY_EXTERNAL_ID_ROW in raw) {
    if (!(EXTERNAL_ID_ROW in raw)) raw[EXTERNAL_ID_ROW] = raw[LEGACY_EXTERNAL_ID_ROW];
    delete raw[LEGACY_EXTERNAL_ID_ROW];
  }
  for (const [name, pick] of Object.entries(raw)) {
    const spec = FIELD_SPEC.find((s) => s.name === name);
    if (!spec) throw new Error(`${path}: "${name}" is not a field the sync needs`);
    if ((pick as any)?.create === true) continue;
    if ((pick as any)?.profile === true) {
      if (!spec.profile) throw new Error(`${path}: "${name}" can't be read from the Connecteam profile - only the legal-name fields can`);
      continue;
    }
    if ((pick as any)?.skip === true) {
      if (requiredForSync(spec)) throw new Error(`${path}: "${name}" is required, so it can't be skipped`);
      const hint = (pick as any).hint;
      if (hint !== undefined) {
        if (spec.target.kind !== "payrollId") throw new Error(`${path}: only "${EXTERNAL_ID_ROW}" can keep an EH Employee ID hint`);
        if (!Number.isInteger(hint) || hint <= 0) throw new Error(`${path}: "${name}".hint must be a Connecteam field id`);
      }
      continue;
    }
    const id = (pick as any)?.id;
    if (!Number.isInteger(id) || id <= 0) throw new Error(`${path}: "${name}" needs { "id": <Connecteam field id> }, { "skip": true }, { "create": true } or (legal names only) { "profile": true }`);
    const exclude = (pick as any).exclude;
    if (exclude !== undefined) {
      if (!Array.isArray(exclude) || exclude.some((v) => typeof v !== "string")) throw new Error(`${path}: "${name}".exclude must be a list of answers`);
      if (!spec.ct.canLeaveOut) throw new Error(`${path}: "${name}" can't leave employees out of the sync`);
    }
    const options = (pick as any).options;
    if (options === undefined) continue;
    if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error(`${path}: "${name}".options must be an object`);
    for (const [option, to] of Object.entries(options)) {
      if (to !== null && typeof to !== "string") throw new Error(`${path}: "${name}" option "${option}" must map to a value or null (not synced)`);
    }
  }
  // The sync's super rule takes all four fields or none (#117).
  const supers = FIELD_SPEC.filter((s) => s.target.kind === "super").map((s) => s.name);
  const skippedSupers = supers.filter((n) => raw[n]?.skip === true);
  if (skippedSupers.length && skippedSupers.length < supers.length) {
    const rest = supers.filter((n) => !skippedSupers.includes(n));
    throw new Error(`${path}: the sync needs all four super fields or none - skip ${rest.join(", ")} too, or un-skip ${skippedSupers.join(", ")}`);
  }
  return Object.fromEntries(
    Object.entries(raw).map(([name, pick]) => [name, Object.fromEntries(Object.entries(pick as object).filter(([key]) => PICK_KEYS.includes(key)))]),
  ) as FieldPicks;
}

export function saveFieldPicks(path: string, picks: FieldPicks): void {
  writeFileSync(path, `${JSON.stringify(picks, null, 2)}\n`);
}
