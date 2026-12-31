/**
 * How the wizard reads the deployed Worker's `/health` (#278): it answers 503,
 * with the reason in the body, when the sync isn't healthy. Runs the wizard's
 * own functions, cut from the script, with a stub `curl` first on PATH or, for
 * the time limit, a server on this computer, so nothing reaches a real Worker.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = readFileSync(join(root, "scripts/setup-wizard.sh"), "utf8");

/** A function's definition from the wizard: one line, or up to the closing `}`. */
function fn(name: string): string {
  const lines = script.split("\n");
  const start = lines.findIndex((l) => l.replace(/ +/g, " ").startsWith(`${name}() {`));
  if (start === -1) throw new Error(`no ${name}() in the wizard`);
  if (lines[start]!.trimEnd().endsWith("}")) return lines[start]!;
  const end = lines.findIndex((l, i) => i > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}

/** Answers as the real curl does: with `-f`, an error status prints curl's own error and drops the body. */
const answers = (status: number, body: string) => `
for arg in "$@"; do
  if [[ ${status} -ge 400 && ( "$arg" == --fail || "$arg" =~ ^-[a-zA-Z]*f ) ]]; then
    echo "curl: (22) The requested URL returned error: ${status}" >&2; exit 22
  fi
done
printf '%s' '${body}'`;
const NO_ANSWER = `echo "curl: (7) Failed to connect" >&2; exit 7`;

const WORKER_URL = "https://eh-payroll-sync.acme.workers.dev";
const SWEPT = "2026-01-02T03:04:05.000Z";
const report = (d1: string, fieldMap: string) =>
  JSON.stringify({ ok: d1 === "ok" && fieldMap === "ok", d1, fieldMap, ops: { webhookAccepted: 7, lastSweepOkAt: SWEPT } });

let bin: string;
beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), "wizard-health-"));
});
afterEach(() => rmSync(bin, { recursive: true, force: true }));

/** Runs `call` as the wizard would, with this stub `curl`. */
function run(call: string, curl: string): string {
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash\n[[ "\${@: -1}" == "${WORKER_URL}/health" ]] || exit 6\n${curl}\n`, { mode: 0o755 });
  return runAt(WORKER_URL, call);
}

/** Runs `call` as the wizard would; the wizard carrying on is part of the check. */
function runAt(workerUrl: string, call: string): string {
  const lines = [
    "set -euo pipefail",
    "DIM= RESET= YELLOW= GREEN=",
    `WORKER_URL=${workerUrl}`,
    ...["ok", "warn", "say", "health_body", "health_num", "health_str", "health_state", "health_check", "next_steps"].map(fn),
    call,
    `printf '\\nCARRIED-ON'`,
  ];
  const r = spawnSync("bash", ["-c", lines.join("\n")], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
    timeout: 10_000,
  });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toMatch(/\nCARRIED-ON$/);
  return r.stdout.replace(/\nCARRIED-ON$/, "").trim();
}

describe("setup wizard, health check after the deploy", () => {
  it("passes when the sync is healthy", () => {
    expect(run("health_check", answers(200, report("ok", "ok")))).toBe("✓ Health check passed: the database and the field map are OK.");
  });

  it.each([
    ["the database is failing", 503, report("error", "ok"), "d1: error, field map: ok"],
    ["the field map is failing", 503, report("ok", "made-up reason"), "d1: ok, field map: made-up reason"],
    // The Worker lists a field map's problems one per line.
    ["the field map has several problems", 503, report("ok", "Invalid field-map:\n  one\n  two"), "d1: ok, field map: Invalid field-map: one two"],
    ["the answer is a web page", 500, "<html>made-up error page</html>", "unreadable"],
    ["the answer is JSON but not a health report", 200, "{}", "unreadable"],
    ["the answer is empty", 503, "", "no answer"],
  ])("says what is wrong when %s", (_, status, body, reason) => {
    expect(run("health_check", answers(status, body))).toBe(`⚠ The health check didn't pass (${reason}) - open ${WORKER_URL}/health to see why.`);
  });

  it("says there was no answer when nothing answers", () => {
    expect(run("health_check", NO_ANSWER)).toContain("didn't pass (no answer)");
  });

  it("runs right after the deploy", () => {
    const deployed = script.indexOf('ok "Deployed: $WORKER_URL"');
    expect(deployed).toBeGreaterThan(-1);
    expect(script.slice(deployed).split("\n")[1]!.trim()).toBe("health_check");
  });
});

// The live webhook check and the wait for the first sweep read these.
describe("setup wizard, reading one value from /health", () => {
  const UNREADABLE: [string, string][] = [
    ["nothing answers", NO_ANSWER],
    ["the answer isn't JSON", answers(500, "error code: 1101")],
    ["the database can't be read", answers(503, '{"ok":false,"d1":"error","fieldMap":"ok","ops":null}')],
  ];

  it.each([200, 503])("reads it whether or not the sync is healthy (%i)", (status) => {
    const body = report("ok", status === 200 ? "ok" : "made-up reason");
    expect(run("health_num webhookAccepted", answers(status, body))).toBe("7");
    expect(run("health_str lastSweepOkAt", answers(status, body))).toBe(SWEPT);
  });

  it.each([
    ...UNREADABLE,
    ["the count isn't a number", answers(200, '{"ok":true,"ops":{"webhookAccepted":"made-up"}}')],
  ])("gives no count, not 0, when %s (#282)", (_, curl) => {
    expect(run("health_num webhookAccepted", curl)).toBe("");
  });

  it.each(UNREADABLE)("gives no text when %s", (_, curl) => {
    expect(run("health_str lastSweepOkAt", curl)).toBe("");
  });

  it.each([
    ["the count is 0", '{"ok":true,"ops":{"webhookAccepted":0}}'],
    ["the report has no such count", '{"ok":true,"ops":{}}'],
  ])("gives 0 when %s", (_, body) => {
    expect(run("health_num webhookAccepted", answers(200, body))).toBe("0");
  });
});

describe("setup wizard, when /health stops answering (#284)", () => {
  // The real curl. While runAt blocks this process, the system still accepts the connection and nothing answers it.
  it("gives up on every kind of read after a few seconds", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const out = runAt(url, `for read in "health_num webhookAccepted" "health_str lastSweepOkAt" health_state; do echo "[$read: $($read)]" & done; wait`);
      expect(out.split("\n").sort()).toEqual(["[health_num webhookAccepted: ]", "[health_state: no answer]", "[health_str lastSweepOkAt: ]"]);
    } finally {
      server.close();
    }
  }, 15_000);

  it("takes an answer cut off part-way for no answer", () => {
    expect(run("health_state", `printf '{"ok":true,'; exit 28`)).toBe("no answer");
  });

  it("reads /health in one place, so no read misses the time limit", () => {
    expect(script.match(/^(?!\s*#).*\bcurl\b.*\/health/gm)).toHaveLength(1);
  });
});

describe("setup wizard, what to try once setup is done", () => {
  it("promises the employee within a minute when the sync is healthy and the first check ran", () => {
    expect(run(`next_steps ${SWEPT}`, answers(200, report("ok", "ok")))).toContain("appears in Employment Hero within ~1 minute");
  });

  it("says the first check can take 15 minutes when it hasn't run", () => {
    expect(run(`next_steps ""`, answers(200, report("ok", "ok")))).toContain("can take up to 15 minutes");
  });

  // The approval check runs without the field map, but nobody can be sent without it.
  it.each([SWEPT, '""'])("says to fix the sync first when it isn't healthy (first check: %s)", (sweptAt) => {
    const out = run(`next_steps ${sweptAt}`, answers(503, report("ok", "made-up reason")));
    expect(out).toContain("d1: ok, field map: made-up reason");
    expect(out).toContain("before you approve a test onboarding pack");
    expect(out).not.toContain("1 minute");
  });
});
