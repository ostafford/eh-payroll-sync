/**
 * `npm run check-migrations`
 *
 * An update changes the database while the version before it is still running,
 * and going back a version leaves the changes in place. So this runs the older
 * version's own Worker tests against the new migrations. CI runs it on every push.
 *
 * The older version is the newest release (tag `release-<n>`) and also what
 * main held before this change, since `update.sh` installs main as it is.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { git, inCleanCopy } from "./lib/clean-copy.js";
import { compareMigrations, type Migrations } from "./lib/migration-check.js";
import { releasedNumbers } from "./lib/release-tags.js";

function read(folder: string): Migrations {
  const files = existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".sql")) : [];
  return Object.fromEntries(files.map((name) => [name, readFileSync(path.join(folder, name), "utf8")]));
}

/** The commits to check against, each with the name to call it by. */
function olderVersions(): Map<string, string> {
  const head = git("rev-parse", "HEAD");
  const older = new Map<string, string>();
  const base = git("merge-base", "HEAD", "origin/main");
  older.set(base === head ? git("rev-parse", "HEAD^1") : base, "main before this change");
  const released = releasedNumbers(git("tag", "--list", "--merged", "HEAD")).reverse();
  const previous = released.find((n) => git("rev-parse", `release-${n}^{commit}`) !== head);
  if (previous !== undefined) older.set(git("rev-parse", `release-${previous}^{commit}`), `release ${previous}`);
  return older;
}

async function check(commit: string, name: string): Promise<boolean> {
  return inCleanCopy(commit, (folder) => {
    const older = path.join(folder, "migrations");
    const { added, problems } = compareMigrations(read(older), read("migrations"));
    if (problems.length > 0) {
      for (const problem of problems) console.error(`✗ ${problem}`);
      return false;
    }
    if (added.length === 0) {
      console.log(`✓ No database changes since ${name}.`);
      return true;
    }
    console.log(`▸ Running ${name} with ${added.join(", ")} applied`);
    rmSync(older, { recursive: true });
    cpSync("migrations", older, { recursive: true });
    try {
      execFileSync("npx", ["--no-install", "vitest", "run", "--project", "worker"], { cwd: folder, stdio: "inherit" });
    } catch {
      console.error(`✗ ${name} doesn't work with ${added.join(", ")}: see the failed tests above. A client's sync would break during the update.`);
      return false;
    }
    console.log(`✓ ${name} still works with ${added.join(", ")}.`);
    return true;
  });
}

async function main(): Promise<void> {
  for (const [commit, name] of olderVersions()) {
    if (!(await check(commit, name))) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
