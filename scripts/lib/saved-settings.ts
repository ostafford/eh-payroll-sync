/**
 * `npm run save-settings`: keeps this computer's settings files and the ones
 * saved in the sync's database in step (#305, ADR-0019). The sync runs on the
 * saved ones. Everything outside this file's logic is handed in, so a test can
 * run it against a local database.
 */
import { checkLeaveTypesFile } from "../../src/leave/leave-types.js";
import { parseFieldMap } from "../../src/mapping/schema.js";
import { savedMarker, type SettingKey } from "../../src/settings/saved.js";
import { canonicalJson } from "../../src/sync/canonical.js";
import { parseFieldPicks } from "./field-picks.js";
import { checkDeployableFieldMap } from "./validate-field-map.js";

export type Mode = "save" | "check" | "if-missing" | "to-files";

/** Exit codes. `DIFFERS` and `NO_DATABASE` come only from a check. */
export const DONE = 0;
export const FAILED = 1;
export const DIFFERS = 3;
export const NO_DATABASE = 4;

/** One settings file on this computer. `text` is undefined when there's no file. */
export interface LocalFile {
  key: SettingKey;
  path: string;
  text: string | undefined;
}

export interface SavedRow {
  key: string;
  /** Null on a marker's row: the setting `key` names was saved once. */
  value: string | null;
}

export interface SettingsDeps {
  files: readonly LocalFile[];
  /** The rows {@link SAVED_SQL} gives, or null when there's no database, or no settings table in it, yet. */
  readSaved(): Promise<SavedRow[] | null>;
  execute(statements: string[]): Promise<void>;
  /** Puts a file back, keeping the one it replaces beside it. Returns where that one went, if there was one. */
  replaceFile(path: string, text: string): string | undefined;
  print(line: string): void;
}

export const SAVED_SQL =
  "SELECT key, value FROM client_settings UNION ALL SELECT key, NULL AS value FROM sync_meta WHERE key LIKE 'saved_%' AND num > 0";

const NAMES: Record<SettingKey, string> = {
  field_map: "field map",
  field_picks: "field check's choices",
  leave_types: "leave types",
};

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** One statement each. The row goes first: a marker with no row would stop the sync. */
export function saveSql(key: SettingKey, value: unknown, at: number): string[] {
  return [
    `INSERT INTO client_settings (key, value, saved_at) VALUES ('${key}', ${quote(JSON.stringify(value))}, ${at}) ` +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value, saved_at = excluded.saved_at;",
    `INSERT INTO sync_meta (key, num, updated_at) VALUES ('${savedMarker(key)}', ${at}, ${at}) ` +
      "ON CONFLICT (key) DO UPDATE SET num = excluded.num, updated_at = excluded.updated_at;",
  ];
}

type Read = { ok: true; value: unknown; /** What it means, defaults filled in, to compare by. */ meaning: unknown } | { ok: false; problems: string[] };

/** Every kind of setting refuses or drops anything it doesn't know, so nothing else, such as staff details, is ever saved. */
function read(key: SettingKey, text: string | undefined): Read {
  if (key === "leave_types") {
    const { problems } = checkLeaveTypesFile(text);
    if (text === undefined || problems.length > 0) return { ok: false, problems };
    const value: unknown = JSON.parse(text);
    return { ok: true, value, meaning: value };
  }
  if (key === "field_map") {
    const check = checkDeployableFieldMap(text);
    if (text === undefined || !check.ok) return { ok: false, problems: check.ok ? [] : check.problems };
    const value: unknown = JSON.parse(text);
    return { ok: true, value, meaning: parseFieldMap(value) };
  }
  try {
    const value = parseFieldPicks(JSON.parse(text ?? ""), "the field check's choices");
    return { ok: true, value, meaning: value };
  } catch (err) {
    return { ok: false, problems: [text === undefined ? "There's no file." : String(err instanceof Error ? err.message : err)] };
  }
}

export async function runSettings(mode: Mode, deps: SettingsDeps, now: number): Promise<number> {
  const { files, print } = deps;
  const rows = await deps.readSaved();
  if (rows === null) {
    if (mode === "check") return NO_DATABASE;
    print("The sync's database isn't ready for saved settings yet, so nothing was saved. The setup wizard or the next update saves them.");
    return DONE;
  }
  const settings = files.map((file) => {
    const text = rows.find((r) => r.key === file.key && r.value !== null)?.value ?? undefined;
    return {
      ...file,
      name: NAMES[file.key],
      local: read(file.key, file.text),
      saved: text === undefined ? undefined : read(file.key, text),
      everSaved: text !== undefined || rows.some((r) => r.key === savedMarker(file.key)),
    };
  });

  if (mode === "save") {
    // All checked before anything is written, so one bad file stops them all.
    const bad = settings.filter((s) => !s.local.ok && !(s.key === "field_picks" && s.text === undefined));
    for (const s of bad) if (!s.local.ok) print([`✗ ${s.path} can't be saved:`, ...s.local.problems.map((p) => `    ${p}`)].join("\n"));
    if (bad.length > 0) {
      print("Nothing was saved.");
      return FAILED;
    }
  }

  let differs = false;
  for (const s of settings) {
    const { local, saved, name } = s;
    const usable = saved?.ok === true ? saved : undefined;
    const same = local.ok && usable !== undefined && canonicalJson(local.meaning) === canonicalJson(usable.meaning);
    if (same) {
      if (mode === "save") print(`✓ The ${name} was already saved: no change.`);
      continue;
    }

    if (mode === "to-files") {
      if (!usable) {
        if (s.everSaved) print(`✗ The saved ${name} can't be used, so ${s.path} was left as it is.`);
        continue;
      }
      const old = deps.replaceFile(s.path, `${JSON.stringify(usable.value, null, 2)}\n`);
      print(`✓ Wrote the saved ${name} to ${s.path}.${old ? ` The one that was there is now ${old}.` : ""}`);
      continue;
    }

    if (!s.everSaved) {
      if (mode === "check" || !local.ok) continue;
      await deps.execute(saveSql(s.key, local.value, now));
      print(`✓ Saved the ${name} in the sync's database.`);
      continue;
    }

    // Something was saved, and it isn't what this computer has.
    if (s.key === "field_picks" && s.text === undefined && mode !== "check") continue;
    differs = true;
    const mark = mode === "save" ? " " : "!";
    if (!usable) {
      const why = saved?.ok === false ? saved.problems.slice(0, 3).join(" ") : "It has gone missing.";
      print(`${mark} The saved ${name} can't be used. ${why}`);
    } else if (!local.ok) {
      print(`${mark} The sync has a saved ${name}, and this computer doesn't have a working one (${s.path}).`);
    } else {
      print(`${mark} The ${name} on this computer isn't the one saved in the sync's database. What differs:`);
      for (const line of differences(usable.meaning, local.meaning)) print(`${mark}     ${line}`);
    }
    if (mode === "save" && local.ok) {
      await deps.execute(saveSql(s.key, local.value, now));
      print(`✓ Saved this computer's ${name} in its place. The sync uses it from its next run.`);
    }
  }

  if (mode === "if-missing" && differs) {
    print("! Nothing above was changed, and the sync uses the saved ones.");
    print("! To use this computer's instead: npm run save-settings");
    print("! To copy the saved ones to this computer: npm run save-settings -- --to-files");
  }
  return mode === "check" && differs ? DIFFERS : DONE;
}

const SHOWN = 12;

/** What differs between two settings, a line each. */
export function differences(saved: unknown, local: unknown): string[] {
  const lines: string[] = [];
  walk(byName(saved), byName(local), "", lines);
  if (lines.length === 0) return ["only the order of its entries"];
  return lines.length > SHOWN ? [...lines.slice(0, SHOWN), `and ${lines.length - SHOWN} more`] : lines;
}

function walk(saved: unknown, local: unknown, path: string, lines: string[]): void {
  // Apart from nothing at all, which canonicalJson writes the same as null. In the field check's choices null is an answer.
  if ((saved === undefined) === (local === undefined) && canonicalJson(saved) === canonicalJson(local)) return;
  if (isObject(saved) && isObject(local)) {
    for (const key of new Set([...Object.keys(saved), ...Object.keys(local)])) walk(saved[key], local[key], path ? `${path}.${key}` : key, lines);
    return;
  }
  lines.push(`${path}: saved ${show(saved)}, this computer ${show(local)}`);
}

/** A field map's `fields` by what each feeds, so a line can name it and one added field doesn't shift the rest. */
function byName(value: unknown): unknown {
  if (!isObject(value) || !Array.isArray(value.fields)) return value;
  const named: Record<string, unknown> = {};
  for (const field of value.fields as Array<{ eh: string }>) {
    let name = field.eh;
    while (name in named) name += " (again)";
    named[name] = field;
  }
  return { ...value, fields: named };
}

function show(value: unknown): string {
  if (value === undefined) return "nothing";
  const text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
