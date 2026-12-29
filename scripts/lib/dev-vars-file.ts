/** `.dev.vars` for the leave scripts and the super check: the file first, then the shell. */
import { readFileSync } from "node:fs";
import { parseDevVars } from "./deploy-config.js";

export function readDevVars(): Record<string, string> {
  try {
    return parseDevVars(readFileSync(".dev.vars", "utf8"));
  } catch {
    return {};
  }
}

/** A setting a script can't run without. Throws, naming it, when it's blank. */
export function need(devVars: Record<string, string>, name: string): string {
  const value = devVars[name]?.trim() || process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set (in .dev.vars or the shell).`);
  return value;
}

export function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
