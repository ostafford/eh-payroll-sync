/** The Leave type mapping is a client's own data: out of git, a placeholder on install, refused by a deploy with leave on. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEAVE_TYPES_FILE } from "../src/leave/leave-types.js";
import { loadLeaveTypes } from "../src/leave/config.js";

const root = process.cwd();
const EXAMPLE = "clients/_example/leave-types.json";
const FIXTURE = readFileSync("test/fixtures/leave-types.json", "utf8");
const DEV_VARS =
  "D1_DATABASE_ID=3f2b8c1e-7a4d-4e9b-9c55-0d1e2f3a4b5c\nEH_BUSINESS_ID=12345\nCT_ONBOARDING_PACK_ID=1\nCT_CUSTOM_PUBLISHER_ID=2\nADMIN_CONNECTEAM_CHANNEL_ID=c\n";

/** A folder of its own, so no test reads or changes this clone's files. */
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leave-types-"));
  cpSync("clients/_example", join(dir, "clients/_example"), { recursive: true });
  cpSync("wrangler.jsonc", join(dir, "wrangler.jsonc"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const install = () => execFileSync("node", [join(root, "scripts/ensure-field-map.mjs")], { cwd: dir });
const write = (file: string, text: string) => {
  mkdirSync(join(dir, "clients/self"), { recursive: true });
  writeFileSync(join(dir, file), text);
};

it("git ignores it and doesn't track it", () => {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  expect(git("check-ignore", LEAVE_TYPES_FILE)).toBe(LEAVE_TYPES_FILE);
  expect(git("ls-files", LEAVE_TYPES_FILE)).toBe("");
});

describe("npm install", () => {
  it("copies the placeholder in, also for a clone that already has its field map", () => {
    write("clients/self/field-map.json", '{"client":"acme"}');
    install();
    expect(readFileSync(join(dir, LEAVE_TYPES_FILE), "utf8")).toBe(readFileSync(EXAMPLE, "utf8"));
    expect(readFileSync(join(dir, "clients/self/field-map.json"), "utf8")).toBe('{"client":"acme"}');
  });

  it("never touches a mapping that's there", () => {
    write(LEAVE_TYPES_FILE, FIXTURE);
    install();
    expect(readFileSync(join(dir, LEAVE_TYPES_FILE), "utf8")).toBe(FIXTURE);
  });
});

describe("npm run deploy:config", () => {
  const deployConfig = (leaveSync: string) => {
    writeFileSync(join(dir, ".dev.vars"), `${DEV_VARS}LEAVE_SYNC=${leaveSync}\n`);
    const run = spawnSync(join(root, "node_modules/.bin/tsx"), [join(root, "scripts/deploy-config.ts")], { cwd: dir, encoding: "utf8" });
    return { status: run.status, output: run.stdout + run.stderr, built: existsSync(join(dir, "wrangler.deploy.json")) };
  };
  beforeEach(() => write("clients/self/field-map.json", readFileSync("test/fixtures/demo-field-map.json", "utf8")));

  it("doesn't care what the mapping says while leave is off", () => {
    for (const text of [readFileSync(EXAMPLE, "utf8"), '{"pairs":"half done"}']) {
      write(LEAVE_TYPES_FILE, text);
      expect(deployConfig("off")).toMatchObject({ status: 0, built: true });
    }
  });

  it("stops before anything changes when the file can't be bundled, even with leave off", () => {
    write(LEAVE_TYPES_FILE, '{ "pairs": [], }');
    const run = deployConfig("off");
    expect(run).toMatchObject({ status: 1, built: false });
    expect(run.output).toContain("isn't valid JSON");
  });

  it("refuses the placeholder with leave on, and builds nothing", () => {
    write(LEAVE_TYPES_FILE, readFileSync(EXAMPLE, "utf8"));
    const run = deployConfig("on");
    expect(run).toMatchObject({ status: 1, built: false });
    expect(run.output).toContain("still has the example's ID");
  });

  it("builds with leave on and a real mapping", () => {
    write(LEAVE_TYPES_FILE, FIXTURE);
    expect(deployConfig("on")).toMatchObject({ status: 0, built: true });
  });
});

describe("loadLeaveTypes, for the Worker", () => {
  it("gives each pair's IDs, from the fixture and never the client's own file", () => {
    expect(loadLeaveTypes()).toEqual([
      { name: "Annual Leave", policyTypeId: "type-annual", leaveCategoryId: 701 },
      { name: "Sick Leave", policyTypeId: "type-personal", leaveCategoryId: 704 },
    ]);
  });

  it("throws on a file with any problem, rather than syncing part of it", () => {
    expect(() => loadLeaveTypes(JSON.parse(readFileSync(EXAMPLE, "utf8")))).toThrow(/example's ID/);
  });
});
