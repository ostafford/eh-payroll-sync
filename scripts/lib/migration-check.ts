/** Whether a new version's migrations can follow an older version's (`npm run check-migrations`). */

/** File name to contents. */
export type Migrations = Record<string, string>;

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
