/** Whether a new version's migrations can follow an older version's (`npm run check-migrations`). */
import { DatabaseSync } from "node:sqlite";

/** File name to contents. */
export type Migrations = Record<string, string>;

export const ROWS_FILE = "test/fixtures/database-rows.sql";

/**
 * `added` are the ones an update would apply. `problems` are changes an update
 * can't carry out: D1 applies each file once, in name order, and never again.
 */
export function compareMigrations(before: Migrations, after: Migrations): { added: string[]; problems: string[] } {
  const last = Object.keys(before).sort().at(-1) ?? "";
  const added = Object.keys(after).filter((name) => !(name in before)).sort();
  const problems = Object.keys(before).sort().flatMap((name) => {
    if (!(name in after)) return [`${name} was removed, but clients already ran it.`];
    return after[name] === before[name] ? [] : [`${name} was changed, but clients already ran it and won't run it again. Add a new one instead.`];
  });
  problems.push(...added.filter((name) => name < last).map((name) => `${name} must come after ${last}, which clients already ran.`));
  return { added, problems };
}

/**
 * Applies the added migrations to a database that holds `rows` (the text of
 * {@link ROWS_FILE}), and returns what went wrong: one that can't be applied, or
 * a row that was lost or changed.
 */
export function tryOnRows(before: Migrations, after: Migrations, rows: string[]): string[] {
  const db = new DatabaseSync(":memory:");
  try {
    for (const name of Object.keys(before).sort()) db.exec(before[name]!);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => String(t.name));
    for (const insert of rows.join("\n").match(/^INSERT INTO [\s\S]*?;$/gm) ?? []) {
      // The rows may be newer than `before`, and name a table it doesn't have yet.
      if (tables.includes(/^INSERT INTO (\w+)/.exec(insert)![1]!)) db.exec(insert);
    }

    const held = tables.map((table) => {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => `"${String(c.name)}"`).join(", ");
      const read = () => JSON.stringify(db.prepare(`SELECT ${columns} FROM "${table}" ORDER BY ${columns}`).all());
      return { table, read, rows: read() };
    });
    const empty = held.filter((t) => t.rows === "[]").map((t) => `${t.table} has no rows in ${ROWS_FILE}. Add made-up ones.`);
    if (empty.length > 0) return empty;

    for (const name of compareMigrations(before, after).added) {
      try {
        db.exec(after[name]!);
      } catch (e) {
        return [`${name} can't be applied to a database with rows in it: ${e instanceof Error ? e.message : e}`];
      }
    }
    return held.flatMap(({ table, read, rows: was }) => {
      try {
        return read() === was ? [] : [`Rows a client has in ${table} would be lost or changed.`];
      } catch {
        return [`${table} would lose a column, or be gone, while the older version still uses it.`];
      }
    });
  } finally {
    db.close();
  }
}
