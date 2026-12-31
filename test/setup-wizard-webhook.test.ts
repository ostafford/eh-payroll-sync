/**
 * The wizard's webhook stage (#195): `--stage webhook` runs it alone on a live
 * deployment. Runs the real wizard from a scratch directory (its own
 * `.dev.vars`, never the clone's) with stub `npm` and `curl` first on PATH:
 * they record what they were asked and answer like Cloudflare and Connecteam,
 * so nothing reaches either.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const WIZARD = join(root, "scripts/setup-wizard.sh");
// See setup-wizard-link.test.ts: an inherited WIZARD_LOG skips the log wrapper.
const { WIZARD_LOG: _log, WIZARD_DETAILS: _details, ...cleanEnv } = process.env;

const URL_ = "https://eh-payroll-sync.acme.workers.dev";
const TARGET = `${URL_}/webhook`;
const SECRET = "webhook-secret-0123456789";
const DEV_VARS = `CT_API_KEY=ct-key-0123456789\nCT_WEBHOOK_SECRET=${SECRET}\n`;

type Hook = { id: number; url: string; featureType?: string; eventTypes?: string[]; isDisabled?: boolean };
const hook = (id: number, over: Partial<Hook> = {}): Hook => ({
  id,
  url: TARGET,
  featureType: "users",
  eventTypes: ["user_updated"],
  isDisabled: false,
  ...over,
});

type Opts = {
  devVars?: string;
  /** Connecteam's webhook list before the stage; after a POST, the new one is added. */
  webhooks?: Hook[];
  /** What `/health` answers, one per read; the last one repeats. `null` is no answer. */
  health?: (string | null)[];
  /** How many seconds each `/health` read takes, on the test's own clock. */
  healthSeconds?: number;
  env?: Record<string, string>;
  input?: string;
};

function wizard(opts: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wizard-webhook-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "package.json"), '{\n  "name": "eh-payroll-sync"\n}\n');
  writeFileSync(join(dir, ".dev.vars"), opts.devVars ?? DEV_VARS);
  const list = join(dir, "webhooks.json");
  writeFileSync(list, JSON.stringify({ data: { webhooks: opts.webhooks ?? [] } }));
  const npmLog = join(dir, "npm.log");
  const curlLog = join(dir, "curl.log");
  const health = join(dir, "health.txt");
  writeFileSync(health, (opts.health ?? ['{"ok":true,"ops":{}}']).map((h) => `${h ?? ""}\n`).join(""));
  // The live delivery check waits 90 seconds in all; the test doesn't: only this clock moves.
  const clock = join(dir, "clock.txt");
  writeFileSync(clock, "1000\n");
  const tick = (seconds: string) => `echo $(( $(cat "${clock}") + ${seconds} )) > "${clock}"`;
  writeFileSync(join(bin, "sleep"), `#!/usr/bin/env bash\n${tick("$1")}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "date"), `#!/usr/bin/env bash\n[[ "$*" == "+%s" ]] && exec cat "${clock}"\nPATH="\${PATH#*:}" exec date "$@"\n`, { mode: 0o755 });
  writeFileSync(
    join(bin, "npm"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${npmLog}"
if [[ "$*" == *deploy:config* ]]; then [[ -z "\${FAIL_CONFIG:-}" ]] || { echo "✗ database mismatch"; exit 1; }; exit 0; fi
if [[ "$*" == *workers-subdomain* ]]; then [[ -z "\${NO_SUBDOMAIN:-}" ]] || { echo "no subdomain" >&2; exit 2; }; echo "${URL_}"; exit 0; fi
exit 0
`,
  );
  // Records "METHOD URL [body]"; the URL is curl's last argument.
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
method=GET body=""
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  [[ "\${args[i]}" == "-X" ]] && method="\${args[i+1]}"
  [[ "\${args[i]}" == "-d" ]] && body="\${args[i+1]}"
done
url="\${args[\${#args[@]}-1]}"
printf '%s %s %s\\n' "$method" "$url" "$body" >> "${curlLog}"
case "$method $url" in
  "GET ${URL_}/health") [[ -n "\${NO_HEALTH:-}" ]] && exit 7
    ${tick(String(opts.healthSeconds ?? 0))}
    n=$(grep -c "^GET ${URL_}/health" "${curlLog}"); total=$(grep -c "" "${health}")
    reply=$(sed -n "$(( n < total ? n : total ))p" "${health}")
    [[ -n "$reply" ]] || exit 7
    printf '%s' "$reply" ;;
  "GET https://api.connecteam.com/settings/v1/webhooks")
    [[ -n "\${LIST_REPLY+set}" ]] && { printf '%s' "$LIST_REPLY"; exit 0; }
    cat "${list}" ;;
  "POST https://api.connecteam.com/settings/v1/webhooks")
    [[ -n "\${POST_FAILS:-}" ]] && { echo '{"detail":"bad request"}'; exit 0; }
    [[ -n "\${POST_UNLISTED:-}" ]] && { echo '{"data":{"id":77}}'; exit 0; }
    node -e 'const f=process.argv[1];const j=JSON.parse(require("fs").readFileSync(f,"utf8"));j.data.webhooks.push({id:77,...JSON.parse(process.argv[2])});require("fs").writeFileSync(f,JSON.stringify(j))' "${list}" "$body"
    echo '{"data":{"id":77}}' ;;
  PUT*)
    # Someone deleted it in Connecteam after the wizard read the list.
    [[ -n "\${PUT_GONE:-}" ]] && { echo '{"data":{"webhooks":[]}}' > "${list}"; echo '{"detail":"not found"}'; exit 0; }
    echo '{"data":{}}' ;;
  DELETE*) echo '{}' ;;
esac
`,
  );
  chmodSync(join(bin, "npm"), 0o755);
  chmodSync(join(bin, "curl"), 0o755);
  const r = spawnSync("bash", [WIZARD, "--stage", "webhook"], {
    cwd: dir,
    input: opts.input ?? "",
    encoding: "utf8",
    env: { ...cleanEnv, PATH: `${bin}:${process.env.PATH}`, WIZARD_DETAILS: join(dir, "wrangler.log"), ...opts.env },
    timeout: 30_000,
  });
  const lines = (f: string) => {
    try {
      return readFileSync(f, "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  const curl = lines(curlLog);
  return { ...r, seconds: Number(lines(clock)[0]) - 1000, npm: lines(npmLog), curl, connecteam: curl.filter((c) => c.includes("api.connecteam.com")) };
}

// All that's left on the screen at the end of a first setup (#288).
const todoList = (r: { stdout: string }) => r.stdout.split("still to do by hand:")[1] ?? "";

describe("setup wizard, --stage webhook", () => {
  it("checks the live deployment, then registers the webhook at the Worker's address", () => {
    const r = wizard();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("Stage 1/1 · Register the Connecteam webhook");
    expect(r.stdout).not.toContain("Cloudflare account");
    expect(r.npm).toEqual(["run --silent deploy:config -- --check-live", "run --silent workers-subdomain -- --print-url"]);
    const post = r.connecteam.filter((c) => c.startsWith("POST "));
    expect(post).toHaveLength(1);
    const body = JSON.parse(post[0]!.slice(post[0]!.indexOf("{")));
    expect(body).toMatchObject({ url: TARGET, featureType: "users", eventTypes: ["user_updated"], secretKey: SECRET, isDisabled: false });
    expect(r.stdout).toContain("registered webhook id 77");
  });

  it("shows the registered webhooks, marking this Worker's", () => {
    const r = wizard({ webhooks: [hook(3, { url: "https://other.example/hook" })] });
    expect(r.stdout).toContain("Connecteam's registered webhooks for this account:");
    expect(r.stdout).toMatch(/-> 77 {2}https:\/\/eh-payroll-sync\.acme\.workers\.dev\/webhook {2}events: user_updated {2}enabled/);
    expect(r.stdout).toMatch(/ {3}3 {2}https:\/\/other\.example\/hook/);
  });

  it("updates a webhook already pointing at the Worker instead of adding one (#82)", () => {
    const r = wizard({ webhooks: [hook(5, { isDisabled: true })] });
    expect(r.connecteam.some((c) => c.startsWith("POST "))).toBe(false);
    const put = r.connecteam.filter((c) => c.startsWith("PUT "));
    expect(put).toHaveLength(1);
    expect(put[0]).toContain("https://api.connecteam.com/settings/v1/webhooks/5 ");
    expect(put[0]).toContain(`"secretKey":"${SECRET}"`);
    expect(r.stdout).toContain("updated the existing webhook id 5");
  });

  it("offers to delete extra webhooks pointing at the Worker, and deletes them on yes", () => {
    const r = wizard({ webhooks: [hook(5), hook(6)], input: "y\n" });
    expect(r.stdout).toContain("Delete the extra webhook(s) 6 in Connecteam");
    expect(r.connecteam.filter((c) => c.startsWith("DELETE "))).toEqual(["DELETE https://api.connecteam.com/settings/v1/webhooks/6 "]);
  });

  it("keeps the extras when the answer is no", () => {
    const r = wizard({ webhooks: [hook(5), hook(6)] });
    expect(r.connecteam.some((c) => c.startsWith("DELETE "))).toBe(false);
  });

  it("never prints the webhook secret", () => {
    const r = wizard();
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it("exits non-zero, listing what's left, when Connecteam doesn't confirm the registration", () => {
    const r = wizard({ env: { POST_FAILS: "1" } });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("could not confirm the webhook registered");
    expect(r.stdout).toContain("still to do by hand:");
  });

  describe("when Connecteam's list doesn't show this Worker's webhook (#291)", () => {
    const MISSING = `no webhook points at ${TARGET}`;

    it("says so in the to-do list, and exits 1, though registering it seemed to work", () => {
      const r = wizard({ env: { POST_UNLISTED: "1" }, webhooks: [hook(3, { url: "https://other.example/hook" })] });
      expect(r.stdout).toContain("registered webhook id 77");
      expect(todoList(r)).toContain(MISSING);
      expect(todoList(r)).toContain("docs/RUNBOOK.md step 6");
      expect(r.status).toBe(1);
    });

    it("leaves one line, not two, when registering it already left one", () => {
      const r = wizard({ env: { POST_FAILS: "1" } });
      expect(r.stdout).toContain(`No webhook points at ${TARGET}`);
      expect(todoList(r).match(/^ *- .*/gm)).toHaveLength(1);
      expect(todoList(r)).toContain("Connecteam webhook - register by API");
    });

    it("leaves one line, not two, when updating it already left one", () => {
      const r = wizard({ env: { PUT_GONE: "1" }, webhooks: [hook(5)] });
      expect(r.stdout).toContain(`No webhook points at ${TARGET}`);
      expect(todoList(r).match(/^ *- .*/gm)).toHaveLength(1);
      expect(todoList(r)).toContain("Connecteam webhook 5 - update its secretKey");
      expect(r.status).toBe(1);
    });

    it.each([
      ["nothing", ""],
      ["a list it can't make sense of", '{"data":{"webhooks":[null]}}'],
      ["an error", '{"detail":"Unauthorized"}'],
    ])("doesn't claim it's missing when the list couldn't be read: Connecteam answered %s", (_, reply) => {
      const r = wizard({ env: { LIST_REPLY: reply } });
      expect(r.stdout).toContain("Couldn't read Connecteam's webhook list");
      expect(r.stdout).not.toContain("No webhook points at");
      expect(r.stdout).not.toContain("still to do by hand:");
      expect(r.status, r.stderr).toBe(0);
    });
  });

  it("stops before Connecteam when the deploy settings don't check out against the live Worker", () => {
    const r = wizard({ env: { FAIL_CONFIG: "1" } });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("database mismatch");
    expect(r.npm).toEqual(["run --silent deploy:config -- --check-live"]);
    expect(r.curl).toEqual([]);
  });

  it("stops before Connecteam when the account has no workers.dev subdomain", () => {
    const r = wizard({ env: { NO_SUBDOMAIN: "1" } });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("Couldn't work out the sync's address");
    expect(r.curl).toEqual([]);
  });

  it("stops before Connecteam when nothing answers at the Worker's /health", () => {
    const r = wizard({ env: { NO_HEALTH: "1" } });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain(`Nothing answers at ${URL_}/health`);
    expect(r.stdout).toContain("If it is, try again");
    expect(r.connecteam).toEqual([]);
  });

  it("stops, touching nothing, when .dev.vars has no webhook secret", () => {
    const r = wizard({ devVars: "CT_API_KEY=ct-key-0123456789\n" });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("run the whole wizard instead");
    expect(r.npm).toEqual([]);
    expect(r.curl).toEqual([]);
  });

  it("on a first setup, still registers the webhook right after the deploy", () => {
    const script = readFileSync(WIZARD, "utf8");
    const deploy = script.search(/^stage "Push secrets \+ deploy"$/m);
    const call = script.search(/^webhook_stage$/m);
    expect(deploy).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(deploy);
    expect(script.slice(call + 1)).not.toMatch(/^\s*webhook_stage\b/m);
  });
});

// Reads of /health in order: is it there, accepted before, rejected before,
// then accepted and rejected again every 5 seconds.
describe("setup wizard, live delivery check (#282)", () => {
  const counts = (webhookAccepted: number, webhookRejected = 0) => JSON.stringify({ ok: true, ops: { webhookAccepted, webhookRejected } });
  const NO_OPS = '{"ok":false,"d1":"error","fieldMap":"ok","ops":null}';
  const check = (health: (string | null)[]) => wizard({ health, input: "y\n" });
  const ACCEPTED = "the Worker accepted a profile update from Connecteam";
  const TODO = "Confirm the first webhook delivery";

  it.each([
    ["nothing answers for the accepted count", [null, counts(7)]],
    ["nothing answers for the rejected count", [counts(7), null]],
    ["the answer isn't JSON", ["error code: 1101", counts(7)]],
    ["the database can't be read", [NO_OPS, counts(7)]],
  ])("skips the check and leaves it to do when, before the edit, %s", (_, before) => {
    const r = check([counts(7), ...before, counts(7, 3)]);
    expect(r.stdout).toContain(`couldn't read ${URL_}/health to baseline the check - skipping.`);
    expect(r.stdout).not.toContain("Now edit ANY mapped field");
    expect(r.stdout).not.toContain(ACCEPTED);
    expect(r.stdout.slice(r.stdout.indexOf("still to do by hand:"))).toContain(TODO);
    expect(r.status).toBe(1);
  });

  it.each([
    ["nothing answers", null],
    ["the answer isn't JSON", "error code: 1101"],
    ["the database can't be read", NO_OPS],
  ])("keeps waiting for the delivery when, during the wait, %s", (_, failed) => {
    const r = check([counts(7), counts(7), counts(7), failed, failed, counts(7), counts(7), counts(8)]);
    expect(r.stdout).toContain(ACCEPTED);
    expect(r.curl.filter((c) => c.startsWith(`GET ${URL_}/health`))).toHaveLength(8);
    expect(r.stderr).not.toContain("syntax error");
    expect(r.status, r.stderr).toBe(0);
  });

  it("doesn't count a failed read as a delivery", () => {
    const r = check([counts(0), counts(0), counts(0), null, null, counts(0)]);
    expect(r.stdout).toContain("no delivery seen in 90s");
    expect(r.stdout).toContain(TODO);
    expect(r.stdout).not.toContain(ACCEPTED);
    expect(r.status).toBe(1);
  });

  it.each([
    ["nothing answers", null],
    ["the answer isn't JSON", "error code: 1101"],
    ["the database can't be read", NO_OPS],
  ])("says it couldn't look, and blames nothing, when for the whole wait %s (#284)", (_, failed) => {
    const r = check([counts(7), counts(7), counts(7), failed]);
    expect(r.stdout).toContain(`couldn't read ${URL_}/health at any point in the wait`);
    expect(r.stdout).toContain("ops.webhookAccepted there is above 7, it did.");
    expect(r.stdout).toContain("ops.webhookRejected is above 0, it arrived with the wrong secret");
    expect(r.stdout).not.toContain("no delivery seen");
    expect(r.stdout).not.toContain("Usual causes");
    expect(r.stdout.slice(r.stdout.indexOf("still to do by hand:"))).toContain(TODO);
    expect(r.status).toBe(1);
  });

  it("says in the to-do list that it couldn't read /health, with both counts to compare (#288)", () => {
    const todo = todoList(check([counts(7, 3), counts(7, 3), counts(7, 3), null]));
    expect(todo).toContain(TODO);
    expect(todo).toContain(`couldn't read ${URL_}/health`);
    expect(todo).toContain("ops.webhookAccepted there was 7");
    expect(todo).toContain("ops.webhookRejected was 3");
    expect(todo).toContain("run ./scripts/setup-wizard.sh --stage webhook");
    expect(todo).not.toContain("no delivery");
  });

  it("says in the to-do list that it couldn't read /health before the edit (#291)", () => {
    const todo = todoList(check([counts(7), null, counts(7)]));
    expect(todo).toContain(TODO);
    expect(todo).toContain(`couldn't read ${URL_}/health before the edit`);
    expect(todo).toContain("docs/RUNBOOK.md step 6, 'Confirm the first delivery'");
    expect(todo).not.toContain("'Verify'");
  });

  it("says in the to-do list that no delivery was seen in 90 seconds (#288)", () => {
    const todo = todoList(check([counts(7)]));
    expect(todo).toContain(TODO);
    expect(todo).toContain("no delivery was seen in 90 seconds");
    expect(todo).toContain("docs/RUNBOOK.md step 6, 'Confirm the first delivery'");
    expect(todo).not.toContain("couldn't read");
  });

  it.each([
    ["accepted", [null, counts(7)]],
    ["rejected", [counts(7), null]],
  ])("still lists the usual causes when only one reading worked, with the first %s count missing (#284)", (_, first) => {
    const r = check([counts(7), counts(7), counts(7), ...first, null]);
    expect(r.stdout).toContain("no delivery seen in 90s. Usual causes:");
    expect(r.stdout).toContain(TODO);
    expect(r.status).toBe(1);
  });

  it("counts the time slow reads take towards the 90 seconds (#284)", () => {
    const r = wizard({ health: [counts(7)], healthSeconds: 5, input: "y\n" });
    expect(r.stdout).toContain("no delivery seen in 90s");
    // Three reads come before the wait, and a round already under way finishes.
    expect(r.seconds).toBeGreaterThanOrEqual(15 + 90);
    expect(r.seconds).toBeLessThanOrEqual(15 + 90 + 15);
  });

  it("sees the first delivery ever, from a count of 0", () => {
    const r = check([counts(0), counts(0), counts(0), counts(1)]);
    expect(r.stdout).toContain(ACCEPTED);
    expect(r.status, r.stderr).toBe(0);
  });

  it("still says when a delivery was rejected", () => {
    const r = check([counts(7), counts(7), counts(7), null, null, counts(7, 1)]);
    expect(r.stdout).toContain("a delivery ARRIVED but was rejected (401)");
    expect(r.status).toBe(1);
  });
});
