/**
 * Which version a client's copy runs (#272): the deploy config carries the
 * short code of the commit being deployed, and `update.sh` prints it. Runs the
 * real scripts in a scratch folder, with stubs first on PATH for anything that
 * would reach the network, so nothing is deployed.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareWithLive } from "../scripts/lib/deploy-config.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const tsx = join(root, "node_modules/.bin/tsx");

// Set inside a git hook, these would point every git command here at the real repo.
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deployed-version-"));
  fillFolder(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What a deploy needs in the repo folder, with made-up values. */
function fillFolder(folder: string) {
  mkdirSync(join(folder, "clients/self"), { recursive: true });
  cpSync(join(root, "wrangler.jsonc"), join(folder, "wrangler.jsonc"));
  cpSync(join(root, "test/fixtures/demo-field-map.json"), join(folder, "clients/self/field-map.json"));
  cpSync(join(root, "test/fixtures/leave-types.json"), join(folder, "clients/self/leave-types.json"));
  writeFileSync(
    join(folder, ".dev.vars"),
    "D1_DATABASE_ID=11111111-2222-3333-4444-555555555555\nEH_BUSINESS_ID=1\nCT_ONBOARDING_PACK_ID=2\nCT_CUSTOM_PUBLISHER_ID=3\nADMIN_CONNECTEAM_CHANNEL_ID=4\n",
  );
}

/** Makes `folder` a git repo with one commit; returns the commit's full code. */
function commitIn(folder: string): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "one");
  return git("rev-parse", "HEAD");
}

/** Runs the real deploy-config script in `folder`; returns the version it put in the built config. */
function builtVersion(folder: string, env: NodeJS.ProcessEnv = process.env): string {
  const run = spawnSync(process.execPath, [tsx, join(root, "scripts/deploy-config.ts")], { cwd: folder, env, encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(readFileSync(join(folder, "wrangler.deploy.json"), "utf8")).vars.DEPLOYED_COMMIT;
}

describe("the version in the deploy config", () => {
  it("is the first 7 characters of the commit being deployed", () => {
    const commit = commitIn(dir);
    expect(builtVersion(dir)).toBe(commit.slice(0, 7));
  });

  it("is unknown, and the config is still built, without a commit to read", () => {
    expect(builtVersion(dir)).toBe("unknown");
    execFileSync("git", ["-C", dir, "init", "-q"]);
    expect(builtVersion(dir)).toBe("unknown");
  });

  it("is unknown when git isn't installed", () => {
    commitIn(dir);
    expect(builtVersion(dir, { ...process.env, PATH: join(dir, "nothing-here") })).toBe("unknown");
  });

  it("is unknown for a copy inside some other project's repo, not that project's commit", () => {
    commitIn(dir);
    const copy = join(dir, "copy");
    fillFolder(copy);
    expect(builtVersion(copy)).toBe("unknown");
  });

  it("isn't listed as a setting the deploy changes", () => {
    const vars = { EH_BUSINESS_ID: "1" };
    const live = [
      { name: "EH_BUSINESS_ID", type: "plain_text", text: "1" },
      { name: "DEPLOYED_COMMIT", type: "plain_text", text: "abc1234" },
    ];
    expect(compareWithLive({ databaseId: "db", vars }, live).varChanges).toEqual([]);
  });
});

describe("update.sh", () => {
  const DEPLOYED = `echo "https://eh-payroll-sync.acme.workers.dev"`;
  const HEALTHY = `echo '{"ok":true,"d1":"ok","fieldMap":"ok","version":"0ld0ld0"}'`;

  /** Runs the real script with every outside command stubbed: `npm` builds a config with this version. */
  function update(version: string, { deploy = DEPLOYED, health = HEALTHY, settings = "" } = {}) {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "bin"));
    cpSync(join(root, "scripts/update.sh"), join(dir, "scripts/update.sh"));
    writeFileSync(join(dir, "package.json"), '{\n  "name": "eh-payroll-sync"\n}\n');
    const stub = (name: string, body: string) => writeFileSync(join(dir, "bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    stub("git", "exit 0");
    stub("npm", `echo "npm $*" >> calls.log
      if [[ "$*" == *save-settings* ]]; then ${settings || ":"}; fi
      [[ "$*" != *deploy:config* ]] || echo '{"vars":{"DEPLOYED_COMMIT":"${version}"}}' > wrangler.deploy.json`);
    stub("npx", `echo "npx $*" >> calls.log; [[ "$*" != *"wrangler deploy"* ]] || { ${deploy}; }`);
    stub("curl", health);
    return spawnSync("bash", ["scripts/update.sh"], {
      cwd: dir,
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
      encoding: "utf8",
      timeout: 15_000,
    });
  }

  // /health can still be answered by the old Worker just after a deploy, so its version isn't the one to print.
  it.each(["abc1234", "unknown"])("ends with the version it deployed (%s)", (version) => {
    const run = update(version);
    expect(run.status).toBe(0);
    expect(run.stdout.trim().split("\n").at(-1)).toBe(`✓ update complete (version: ${version})`);
  });

  // #305: the old Worker never reads the table, and the new one starts on what's saved in it.
  it("saves settings never saved before, between the migrations and the deploy", () => {
    expect(update("abc1234").status).toBe(0);
    const calls = readFileSync(join(dir, "calls.log"), "utf8").split("\n");
    const at = (part: string) => calls.findIndex((c) => c.includes(part));
    expect(calls[at("save-settings")]).toBe("npm run --silent save-settings -- --if-missing");
    expect(at("migrations apply")).toBeLessThan(at("save-settings"));
    expect(at("save-settings")).toBeLessThan(at("wrangler deploy"));
  });

  it("says again at the end that this computer's settings aren't the ones in use", () => {
    const run = update("abc1234", { settings: `echo "! made-up difference"` });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("! made-up difference");
    const lines = run.stdout.trim().split("\n");
    expect(lines.at(-1)).toBe("✓ update complete (version: abc1234)");
    expect(lines.at(-2)).toMatch(/^! .*aren't the ones the sync uses/);
  });

  it("doesn't deploy when the settings can't be saved, and shows why", () => {
    const run = update("abc1234", { settings: `echo "✗ made-up database error" >&2; exit 1` });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("made-up database error");
    expect(readFileSync(join(dir, "calls.log"), "utf8")).not.toContain("wrangler deploy");
  });

  // A copy on the client's own domain prints that instead (#273).
  it("finishes, saying to check /health by hand, when the deploy prints no workers.dev address", () => {
    const run = update("abc1234", { deploy: `echo "  sync.example.com (custom domain)"`, health: "exit 99" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain("couldn't read the sync's address");
    expect(run.stderr).toContain("check it by hand by opening /health");
    expect(run.stdout.trim().split("\n").at(-1)).toBe("✓ update complete (version: abc1234)");
  });

  it("stops and shows the deploy's own error when the deploy fails", () => {
    const run = update("abc1234", { deploy: `echo "made-up deploy error" >&2; exit 1` });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("made-up deploy error");
    expect(run.stdout + run.stderr).not.toContain("new version is deployed");
    expect(run.stdout).not.toContain("update complete");
  });

  it("stops and shows curl's own error when /health can't be reached", () => {
    const error = "curl: (7) Failed to connect to eh-payroll-sync.acme.workers.dev port 443";
    const run = update("abc1234", { health: `echo "${error}" >&2; exit 7` });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(error);
    expect(run.stdout).not.toContain("update complete");
  });

  /** Answers as the real curl does: with `-f`, an error status prints curl's own error and drops the body. */
  const answers = (status: number, body: string) => `
    for arg in "$@"; do
      if [[ ${status} -ge 400 && ( "$arg" == --fail || "$arg" =~ ^-[a-zA-Z]*f ) ]]; then
        echo "curl: (22) The requested URL returned error: ${status}" >&2; exit 22
      fi
    done
    printf '%s' '${body}'`;

  it("shows what is wrong when /health answers 503", () => {
    const body = '{"ok":false,"d1":"error","fieldMap":"ok"}';
    const run = update("abc1234", { health: answers(503, body) });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(`/health not ok: ${body}`);
    expect(run.stdout).not.toContain("update complete");
  });

  it.each([
    ["nothing answers", `echo "curl: (7) Failed to connect" >&2; exit 7`],
    ["the answer is empty", answers(503, "")],
    ["the answer is a web page", answers(500, "<html>made-up error page</html>")],
    ["the answer is JSON but not a health report", answers(200, "null")],
  ])("says /health couldn't be read, without a stack trace, when %s", (_, health) => {
    const run = update("abc1234", { health });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("couldn't read /health");
    expect(run.stderr).not.toMatch(/^\s+at /m);
    expect(run.stdout).not.toContain("update complete");
  });

  // The real curl. While spawnSync blocks this process, the system still accepts the connection and nothing answers it.
  it("gives up on a /health that accepts the connection and never answers (#286)", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const silent = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const health = `args=("$@"); args[$# - 1]="${silent}/health"; PATH="\${PATH#*:}"; exec curl --noproxy '*' "\${args[@]}"`;
      const run = update("abc1234", { health });
      expect(run.signal).toBeNull();
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("couldn't read /health: no answer");
      expect(run.stdout).not.toContain("update complete");
    } finally {
      server.close();
    }
  }, 20_000);

  // Without it, someone could think the update didn't go through (#289).
  it.each([
    ["nothing answers", `echo "curl: (7) Failed to connect" >&2; exit 7`],
    ["it answers 503", answers(503, '{"ok":false,"d1":"error","fieldMap":"ok"}')],
  ])("says the new version is already deployed, and to open /health, when %s", (_, health) => {
    const run = update("abc1234", { health });
    expect(run.status).not.toBe(0);
    const last = run.stderr.trim().split("\n").at(-1);
    expect(last).toContain("the new version is deployed (version: abc1234)");
    expect(last).toContain("open https://eh-payroll-sync.acme.workers.dev/health");
    expect(run.stdout).not.toContain("update complete");
  });

  it("shows what answered in place of /health", () => {
    const run = update("abc1234", { health: answers(500, "error code: 1101") });
    expect(run.stderr).toContain("error code: 1101");
  });
});
