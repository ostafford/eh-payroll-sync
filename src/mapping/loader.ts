/**
 * Resolves this deployment's field-map and validates it. The Worker uses the one
 * saved in D1 ({@link readFieldMap}, ADR-0019), and the bundled one until then. One
 * repo clone serves one client (`clients/self/`); `FIELD_MAP_CLIENT` only needs
 * setting for a multi-tenant deployment. A missing or invalid map throws - the cron
 * (and `/health`) surfaces it rather than the Worker running with a broken config.
 */
import { SavedSettingError, readSavedSetting, type SettingsDb } from "../settings/saved.js";
import { parseFieldMap, type FieldMap } from "./schema.js";
import { FIELD_MAPS, DEFAULT_CLIENT } from "./registry.js";

export class FieldMapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FieldMapError";
  }
}

let cache: { client: string; map: FieldMap } | null = null;

/**
 * Resolve the field-map for this deployment. With no argument (or a blank
 * `FIELD_MAP_CLIENT`) it loads `clients/self/` - the single-client default.
 */
export function loadFieldMap(client?: string | null): FieldMap {
  const key = client && client.trim() !== "" ? client.trim() : DEFAULT_CLIENT;
  if (cache?.client === key) return cache.map;

  const raw = FIELD_MAPS[key];
  if (raw === undefined) {
    throw new FieldMapError(
      `No field-map bundled for FIELD_MAP_CLIENT="${key}". ` +
        `Add clients/${key}/field-map.json and register it in src/mapping/registry.ts. ` +
        `Bundled clients: ${Object.keys(FIELD_MAPS).join(", ") || "(none)"}.`,
    );
  }

  let map: FieldMap;
  try {
    map = parseFieldMap(raw);
  } catch (err) {
    throw new FieldMapError(
      `Field-map for "${key}" is invalid. ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  cache = { client: key, map };
  return map;
}

/**
 * The field map this deployment syncs with. Read on every run, so a newly saved
 * one needs no deploy. Throws {@link FieldMapError} when the map itself is at
 * fault, and anything else when D1 couldn't be read, which may pass.
 */
export async function readFieldMap(db: SettingsDb, client?: string | null): Promise<FieldMap> {
  let saved: unknown;
  try {
    saved = await readSavedSetting(db, "field_map");
  } catch (err) {
    if (err instanceof SavedSettingError) throw new FieldMapError(`The field map can't be used. ${err.message}`);
    throw err;
  }
  if (saved === undefined) return loadFieldMap(client);
  try {
    return parseFieldMap(saved);
  } catch (err) {
    throw new FieldMapError(`The field map saved in the sync's database can't be used. ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Test-only: drop the memoised map. */
export function resetFieldMapCache(): void {
  cache = null;
}
