/**
 * A copy of one commit, without anything that is only on this computer: no
 * `.dev.vars`, and the placeholder settings in place of a client's own.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { git } from "./git.js";

const COPIES = ".release-build";

export async function inCleanCopy<T>(commit: string, use: (folder: string) => T | Promise<T>): Promise<T> {
  mkdirSync(COPIES, { recursive: true });
  const folder = path.resolve(mkdtempSync(path.join(COPIES, "copy-")));
  try {
    const tar = path.join(folder, "copy.tar");
    git("archive", "--format=tar", `--output=${tar}`, commit);
    execFileSync("tar", ["-xf", tar, "-C", folder]);
    rmSync(tar);
    return await use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The commit's own packages, which npm checks against its lockfile, not the ones installed here. Adds the placeholder settings too. */
export function installPackages(folder: string): void {
  runIn(folder, "npm", ["ci", "--no-audit", "--no-fund"]);
}

/** Runs a command quietly. Throws with everything it said when it fails. */
export function runIn(folder: string, command: string, args: string[]): void {
  try {
    execFileSync(command, args, {
      cwd: folder,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
  } catch (e) {
    const { stdout, stderr } = e as { stdout?: string; stderr?: string };
    throw new Error(`\`${[command, ...args].join(" ")}\` failed.\n${stdout ?? ""}${stderr ?? ""}`);
  }
}
