/**
 * The wizard and the settings saved in the sync's database (#305): it says what
 * differs before a stage changes anything, and saves them just before it
 * deploys. Runs the wizard's own functions, cut from the script, with a stub
 * `npm`, so nothing reaches Cloudflare.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const script = readFileSync(fileURLToPath(new URL("../scripts/setup-wizard.sh", import.meta.url)), "utf8");

function fn(name: string): string {
  const lines = script.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^${name}\\(\\) +\\{`).test(l));
  if (start === -1) throw new Error(`no ${name}() in the wizard`);
  if (lines[start]!.trimEnd().endsWith("}")) return lines[start]!;
  return lines.slice(start, lines.findIndex((l, i) => i > start && l === "}") + 1).join("\n");
}

/** Runs `commands` with a stub npm that prints DIFFERENCE and exits `code`. */
function run(commands: string, code: number, answers = "") {
  const bin = mkdtempSync(join(tmpdir(), "wizard-settings-"));
  try {
    writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash\necho "$*" >> "${bin}/calls"\necho "! DIFFERENCE"\nexit ${code}\n`, { mode: 0o755 });
    writeFileSync(join(bin, "calls"), "");
    const body = ["set -euo pipefail", "BOLD= DIM= RESET= BLUE= YELLOW= RED= GREEN=", 'SETTINGS_CHECKED=""']
      .concat(["confirm", "warn", "note", "ok", "fail", "settings_check", "save_settings"].map(fn), commands, "echo CARRIED-ON")
      .join("\n");
    const r = spawnSync("bash", ["-c", body], { input: answers, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, timeout: 10_000 });
    return { ...r, calls: readFileSync(join(bin, "calls"), "utf8").trim().split("\n") };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe("settings_check", () => {
  it("says what differs and asks, once in a run", () => {
    const r = run("settings_check; settings_check", 3, "y\n");
    expect(r.stdout.match(/DIFFERENCE/g)).toHaveLength(1);
    expect(r.stdout).toContain("CARRIED-ON");
    expect(r.calls).toEqual(["run --silent save-settings -- --check"]);
  });

  it("stops on a no, with how to take the saved ones instead", () => {
    const r = run("settings_check", 3, "n\n");
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain("npm run save-settings -- --to-files");
    expect(r.stdout).not.toContain("CARRIED-ON");
  });

  it("says nothing before there's a database, and looks again later", () => {
    const r = run("settings_check; settings_check", 4);
    expect(r.stdout).toBe("CARRIED-ON\n");
    expect(r.calls).toHaveLength(2);
  });

  it("carries on when it can't compare, except once the database must be there", () => {
    expect(run("settings_check", 1).stdout).toContain("CARRIED-ON");
    const r = run("settings_check required", 1);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain("CARRIED-ON");
  });
});

describe("where the wizard uses them", () => {
  // The link stage takes Baselines by the file's map, and the sync compares by the saved one.
  it("compares before the link stage runs alone on a live sync, saying what's at stake", () => {
    const link = fn("link_stage");
    expect(link.indexOf("settings_check link")).toBeGreaterThan(link.indexOf("before-deploy"));
    expect(link.indexOf("settings_check link")).toBeLessThan(link.indexOf("preflight_check"));
    const r = run("settings_check link", 3, "n\n");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("the sync goes by the saved one");
    expect(r.stdout).not.toContain("when the wizard deploys");
  });

  const main = script.slice(script.indexOf('banner "eh-payroll-sync'));
  const stage = (name: string) => {
    const from = main.indexOf(`stage "${name}"`);
    expect(from, name).toBeGreaterThan(-1);
    const to = main.indexOf('\nstage "', from + 1);
    return main.slice(from, to === -1 ? undefined : to);
  };

  it.each([
    ["Connecteam field check", "\nfield_check\n"],
    ["Field map", "npm run --silent discover"],
  ])("%s compares before it changes anything", (name, change) => {
    const text = stage(name);
    expect(text.indexOf("\nsettings_check\n")).toBeGreaterThan(-1);
    expect(text.indexOf("\nsettings_check\n")).toBeLessThan(text.indexOf(change));
  });

  it("compares again once the database is there, before the link stage", () => {
    const text = stage("Provision Cloudflare resources");
    expect(text.indexOf("\nsettings_check required\n")).toBeGreaterThan(text.indexOf("d1 migrations apply"));
    expect(text.indexOf("\nsettings_check required\n")).toBeLessThan(text.indexOf("link_stage before-deploy"));
  });

  // A saved map acts at once. Any earlier, a run stopped halfway would leave a live sync on a half-made map.
  it("saves them only just before the deploy", () => {
    expect(main.match(/^save_settings$/gm)).toHaveLength(1);
    const text = stage("Push secrets + deploy");
    expect(text.indexOf("\nsave_settings\n")).toBeGreaterThan(text.indexOf("put_secret BASELINE_KEY"));
    expect(text.indexOf("\nsave_settings\n")).toBeLessThan(text.indexOf("wr_quiet deploy"));
  });

  it("doesn't deploy when they can't be saved", () => {
    const r = run("save_settings", 1);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain("CARRIED-ON");
  });
});
