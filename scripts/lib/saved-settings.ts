import { savedMarker, type SettingKey } from "../../src/settings/saved.js";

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
