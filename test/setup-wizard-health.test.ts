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
function run(call: string, curl: string, timeout?: number): string {
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash\n[[ "\${@: -1}" == "${WORKER_URL}/health" ]] || exit 6\n${curl}\n`, { mode: 0o755 });
  return runAt(WORKER_URL, call, timeout);
}

/** Runs `call` as the wizard would; the wizard carrying on is part of the check. */
function runAt(workerUrl: string, call: string, timeout = 10_000): string {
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
    timeout,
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

// A whole wait starts a few hundred short processes, so allow for a slow computer.
describe("setup wizard, waiting for the first approval check (#286)", { timeout: 60_000 }, () => {
  const TODO = "Confirm the first approval check ran";
  const NOT_YET = '{"ok":true,"d1":"ok","fieldMap":"ok","ops":{"lastSweepOkAt":null}}';
  const NO_OPS = '{"ok":false,"d1":"error","fieldMap":"ok","ops":null}';
  const RAN = report("ok", "ok");

  /**
   * Runs the wait on its own clock, which only `sleep` and slow reads move.
   * `replies` are what `/health` answers, one per read; the last one repeats, and
   * `null` is no answer. The first is the read before the wait is offered.
   */
  function wait(replies: (string | null)[], { readSeconds = 0, reply = "y" } = {}) {
    const file = (name: string) => join(bin, name);
    const tick = (seconds: string) => `echo $(( $(cat "${file("clock")}") + ${seconds} )) > "${file("clock")}"`;
    writeFileSync(file("clock"), "1000\n");
    writeFileSync(file("reads"), "");
    writeFileSync(file("replies"), replies.map((r) => `${r ?? ""}\n`).join(""));
    writeFileSync(file("sleep"), `#!/usr/bin/env bash\n${tick("$1")}\n`, { mode: 0o755 });
    writeFileSync(file("date"), `#!/usr/bin/env bash\n[[ "$*" == "+%s" ]] || exit 1\ncat "${file("clock")}"\n`, { mode: 0o755 });
    const curl = `
      echo read >> "${file("reads")}"; ${tick(String(readSeconds))}
      n=$(grep -c "" "${file("reads")}")
      reply=$(sed -n "$(( n < ${replies.length} ? n : ${replies.length} ))p" "${file("replies")}")
      [[ -n "$reply" ]] || exit 28
      printf '%s' "$reply"`;
    const out = run(
      [fn("confirm"), fn("first_check_wait"), "SKIPPED=()", `first_check_wait <<< "${reply}"`, `printf 'TODO: %s\\n' "\${SKIPPED[*]-}"`, `echo "SWEEP_AT: $sweep_at"`].join("\n"),
      curl,
      50_000,
    );
    return { out, seconds: Number(readFileSync(file("clock"), "utf8")) - 1000 };
  }

  it("doesn't offer to wait when the first check already ran", () => {
    const { out, seconds } = wait([RAN]);
    expect(out).not.toContain("Wait here");
    expect(out).toContain(`SWEEP_AT: ${SWEPT}`);
    expect(seconds).toBe(0);
  });

  it("doesn't wait when the answer is no", () => {
    const { out, seconds } = wait([NOT_YET], { reply: "n" });
    expect(out).toMatch(/SWEEP_AT:$/);
    expect(seconds).toBe(0);
  });

  it("stops waiting once the check has run, whatever the reads before it did", () => {
    const { out, seconds } = wait([null, NOT_YET, null, NO_OPS, RAN]);
    expect(out).toContain(`the first approval check ran (${SWEPT})`);
    expect(out).toContain(`SWEEP_AT: ${SWEPT}`);
    expect(out).not.toContain(TODO);
    expect(seconds).toBe(60);
  });

  it("says the check hasn't run when it could look and saw no time", () => {
    const { out, seconds } = wait([NOT_YET]);
    expect(out).toContain("the first check hasn't run after 16 minutes");
    expect(out).toContain(`TODO: ${TODO}`);
    expect(out).toMatch(/SWEEP_AT:$/);
    expect(seconds).toBe(960);
  });

  it("still says so when only one reading in the wait worked", () => {
    expect(wait([null, null, NOT_YET, null]).out).toContain("the first check hasn't run after 16 minutes");
  });

  it.each([
    ["nothing answers", null],
    ["the answer isn't JSON", "error code: 1101"],
    ["the database can't be read", NO_OPS],
  ])("says it couldn't look when for the whole wait %s", (_, failed) => {
    // The read before the wait worked: only readings in the wait count.
    const { out } = wait([NOT_YET, failed]);
    expect(out).toContain(`couldn't read ${WORKER_URL}/health at any point in the wait`);
    expect(out).not.toContain("hasn't run");
    // `finish` clears the screen next, so only the to-do line stays in view.
    expect(out).toContain(`TODO: ${TODO}: the wizard couldn't read /health`);
    expect(out).toMatch(/SWEEP_AT:$/);
  });

  it("ends about 16 minutes after it starts when each read takes 5 seconds", () => {
    const readSeconds = 5;
    const { out, seconds } = wait([NOT_YET], { readSeconds });
    // One read comes before the wait, and a round already under way finishes.
    expect(seconds - readSeconds).toBeGreaterThanOrEqual(960);
    expect(seconds - readSeconds).toBeLessThan(960 + 15 + readSeconds);
    expect(out.match(/\d+ min /g)!.map((m) => parseInt(m))).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
  });

  it("runs before the wizard says what to try next", () => {
    const call = script.search(/^\[\[ -z "\$\{WORKER_URL:-\}" \]\] \|\| first_check_wait$/m);
    expect(call).toBeGreaterThan(-1);
    expect(script.indexOf('\nnext_steps "$sweep_at"')).toBeGreaterThan(call);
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
