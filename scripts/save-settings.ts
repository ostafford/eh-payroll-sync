/**
 * `npm run save-settings [-- --check | --if-missing | --to-files]`
 *
 * The sync runs on the settings saved in its own database (ADR-0019): the field
 * map, and the leave types when leave balances aren't off. The field check's
 * choices are kept beside them. This saves the files in clients/self there,
 * after saying what differs. The sync uses them from its next run, with no deploy.
 *
 *  --check       changes nothing. Exits 0 when nothing differs, 3 when something
 *                does (it says what), 4 when there's no database to compare with yet.
 *  --if-missing  saves only what was never saved, and says what differs. For
 *                update.sh and `npm run deploy`, right after they check the deploy
 *                config, so it isn't checked again here.
 *  --to-files    the other way: writes the saved settings to clients/self,
 *                keeping each file it replaces as <name>.<time>.local.json.
 *
 * Exit code otherwise: 0 = done, 1 = a file can't be used or the database
 * couldn't be reached, 2 = an unknown option.
 * Env (.dev.vars): D1_DATABASE_ID and the deploy's own settings.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LEAVE_TYPES_FILE } from "../src/leave/leave-types.js";
import { leaveMode } from "../src/leave/settings.js";
import { DATABASE_ID_KEY, DEPLOY_CONFIG_PATH } from "./lib/deploy-config.js";
import { readDevVars, readIfThere } from "./lib/dev-vars-file.js";
import { checkDeployConfig, d1, d1Script } from "./lib/remote-d1.js";
import { SAVED_SQL, runSettings, type LocalFile, type Mode, type SavedRow } from "./lib/saved-settings.js";
import { checkDeployableFieldMap } from "./lib/validate-field-map.js";

const MODES: Record<string, Mode> = { "--check": "check", "--if-missing": "if-missing", "--to-files": "to-files" };

function modeOf(args: string[]): Mode {
  const mode = args.length === 0 ? "save" : args.length === 1 ? MODES[args[0]!] : undefined;
  if (mode) return mode;
  console.error(`Use one of ${Object.keys(MODES).join(", ")}, or nothing to save. Nothing was changed.`);
  process.exit(2);
}

async function main(): Promise<void> {
  const mode = modeOf(process.argv.slice(2));
  const devVars = readDevVars();
  const folder = `clients/${devVars.FIELD_MAP_CLIENT?.trim() || "self"}`;
  const file = (key: LocalFile["key"], path: string): LocalFile => ({ key, path, text: readIfThere(path) });
  const fieldMap = file("field_map", `${folder}/field-map.json`);
  const files = [fieldMap, file("field_picks", `${folder}/field-picks.json`)];
  if (leaveMode(devVars.LEAVE_SYNC) !== "off") files.push(file("leave_types", LEAVE_TYPES_FILE));

  const readSaved = async (): Promise<SavedRow[] | null> => {
    if (!devVars[DATABASE_ID_KEY]?.trim()) return null;
    if (mode !== "if-missing") checkDeployConfig(["--allow-missing-secrets", "--allow-unready-settings"]);
    try {
      return d1(SAVED_SQL) as SavedRow[];
    } catch (err) {
      if (/no such table/.test(String(err))) return null;
      throw err;
    }
  };

  try {
    process.exitCode = await runSettings(
      mode,
      {
        files,
        readSaved,
        execute: async (statements) => d1Script(statements.join("\n")),
        replaceFile: (path, text) => {
          const previous = path.replace(/\.json$/, `.${new Date().toISOString().slice(0, 19).replaceAll(":", "")}.local.json`);
          const there = existsSync(path);
          mkdirSync(dirname(path), { recursive: true });
          if (there) renameSync(path, previous);
          writeFileSync(path, text);
          return there ? previous : undefined;
        },
        print: (line) => console.log(line),
      },
      Date.now(),
    );
  } finally {
    // It was built without checking the field map, so it mustn't be left to deploy a placeholder by hand.
    if (mode !== "if-missing" && !checkDeployableFieldMap(fieldMap.text).ok) rmSync(DEPLOY_CONFIG_PATH, { force: true });
  }
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
