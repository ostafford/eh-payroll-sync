/**
 * A copy of one commit, without anything that is only on this computer: no
 * `.dev.vars`, and the placeholder settings in place of a client's own.
 *
 * It sits inside the repo so that Node finds this folder's node_modules from it,
 * and always at the same depth, because the built files name those paths.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";

const BUILDS = ".release-build";

export function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
}

export async function inCleanCopy<T>(commit: string, use: (folder: string) => T | Promise<T>): Promise<T> {
  mkdirSync(BUILDS, { recursive: true });
  const folder = path.resolve(mkdtempSync(path.join(BUILDS, "copy-")));
  try {
    const tar = path.join(folder, "copy.tar");
    git("archive", "--format=tar", `--output=${tar}`, commit);
    execFileSync("tar", ["-xf", tar, "-C", folder]);
    rmSync(tar);
    execFileSync(process.execPath, ["scripts/ensure-field-map.mjs"], { cwd: folder, stdio: "ignore" });
    return await use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
