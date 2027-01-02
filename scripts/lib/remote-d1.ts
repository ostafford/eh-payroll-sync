/**
 * The live D1 database, from a local script: through the built config
 * (wrangler.deploy.json), and only once that config checks out against the
 * live Worker (`npm run deploy:config -- --check-live`), so a script never
 * reads or writes a database other than the live one. Used by the link stage
 * and the preflight.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { DEPLOY_CONFIG_PATH } from "./deploy-config.js";

const DATABASE = "eh-payroll-sync";

/**
 * Builds wrangler.deploy.json and checks it against the live Worker; throws if
 * it doesn't check out. `extra` adds deploy:config flags: the preflight, a
 * read-only caller, skips the live secrets check, since a read needs the
 * database, not the live Worker's secrets.
 */
export function checkDeployConfig(extra: readonly string[] = []): void {
  try {
    execFileSync("npm", ["run", "--silent", "deploy:config", "--", "--check-live", ...extra], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    throw new Error(`The deploy settings aren't ready:\n${err.stdout ?? ""}${err.stderr ?? ""}`.trimEnd());
  }
}

const d1Args = (sql: string) => ["--yes", "wrangler", "d1", "execute", DATABASE, "--remote", "--json", "--command", sql, "--config", DEPLOY_CONFIG_PATH];

/** Runs one SQL statement on the live database; call {@link checkDeployConfig} first. */
export function d1(sql: string): unknown[] {
  let out: string;
  try {
    out = execFileSync("npx", d1Args(sql), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    throw new Error(`wrangler d1 execute failed:\n${err.stdout ?? ""}\n${err.stderr ?? ""}`);
  }
  const results = JSON.parse(out.slice(out.search(/[[{]/))) as Array<{ results?: unknown[] }>;
  return results.flatMap((r) => r.results ?? []);
}

/** Most of one statement script `d1Script` sends per `wrangler d1 execute`, to stay inside the command-line limit. */
export const MAX_SCRIPT_CHARS = 400_000;

/**
 * Splits a script of one-statement-per-line SQL into runs of at most `max`
 * characters, keeping each statement whole and in order.
 */
export function scriptBatches(sql: string, max = MAX_SCRIPT_CHARS): string[] {
  const batches: string[] = [];
  let batch = "";
  for (const line of sql.split("\n")) {
    if (!line.trim()) continue;
    if (batch && batch.length + 1 + line.length > max) {
      batches.push(batch);
      batch = "";
    }
    batch = batch ? `${batch}\n${line}` : line;
  }
  if (batch) batches.push(batch);
  return batches;
}

/** Runs a one-statement-per-line script, in as few `wrangler d1 execute` calls as fit. */
export function d1Script(sql: string): void {
  for (const batch of scriptBatches(sql)) d1(batch);
}

/** {@link d1Script} without holding up the screen: saves the link stage's answers while the admin carries on (#311). */
export async function d1ScriptInBackground(sql: string): Promise<void> {
  const run = promisify(execFile);
  for (const batch of scriptBatches(sql)) await run("npx", d1Args(batch), { maxBuffer: 64 * 1024 * 1024 });
}
