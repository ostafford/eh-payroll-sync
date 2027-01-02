/**
 * This client's own settings, saved in D1 (`client_settings`, ADR-0019). Shared
 * by the Worker and the local scripts, so they can't disagree on what's saved.
 */
export type SettingKey = "field_map" | "field_picks" | "leave_types";

/** The `sync_meta` key saying a setting was saved once, so a row gone since isn't taken for one never saved. */
export const savedMarker = (key: SettingKey): string => `saved_${key}_at`;

/** A saved setting that can't be used. Trying again won't help: someone has to save a good one. */
export class SavedSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SavedSettingError";
  }
}

/** The part of D1 a read needs. Worker health fakes and the local scripts satisfy it too. */
export interface SettingsDb {
  prepare(query: string): { all(): Promise<{ results: unknown[] }> };
}

const valueSql = (key: SettingKey) => `SELECT value FROM client_settings WHERE key = '${key}'`;
const markerSql = (key: SettingKey) => `SELECT num FROM sync_meta WHERE key = '${savedMarker(key)}' AND num > 0`;

/** One setting's saved text, and whether one was ever saved. */
async function readSavedText(db: SettingsDb, key: SettingKey): Promise<{ text: string | null; everSaved: boolean }> {
  const text = await readRow(db, key);
  if (text !== null) return { text, everSaved: true };
  const [marker] = (await db.prepare(markerSql(key)).all()).results as Array<{ num?: unknown }>;
  if (typeof marker?.num !== "number") return { text: null, everSaved: false };
  // The marker is written after the row, so a first save landing between these reads left a row by now.
  return { text: await readRow(db, key), everSaved: true };
}

async function readRow(db: SettingsDb, key: SettingKey): Promise<string | null> {
  try {
    const [row] = (await db.prepare(valueSql(key)).all()).results as Array<{ value?: unknown }>;
    return typeof row?.value === "string" ? row.value : null;
  } catch (err) {
    // A database from before migration 0015 has nothing saved. Any other failure may pass, so it's thrown.
    if (/no such table: client_settings/.test(String(err))) return null;
    throw err;
  }
}

/** A saved setting's contents, or undefined when none was ever saved. Throws {@link SavedSettingError} for one gone or unreadable. */
export async function readSavedSetting(db: SettingsDb, key: SettingKey): Promise<unknown> {
  const { text, everSaved } = await readSavedText(db, key);
  if (text === null) {
    if (everSaved) throw new SavedSettingError("It was saved in the sync's database before, and is missing now.");
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SavedSettingError("The one saved in the sync's database isn't valid JSON.");
  }
}
