/**
 * The deploy config with leave off, preview and on (ADR-0017). Off must build
 * exactly what this repo built before leave existed.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  DATABASE_ID_KEY,
  REQUIRED_SECRETS,
  compareWithLive,
  missingLeaveSecrets,
  renderDeployConfig,
  stripJsonc,
  unrecognisedLeaveSync,
  type LiveBinding,
} from "../scripts/lib/deploy-config.js";
import { LEAVE_DLQ_NAME, LEAVE_QUEUE_NAME } from "../src/leave/settings.js";

const template = readFileSync("wrangler.jsonc", "utf8");
const devVars = {
  [DATABASE_ID_KEY]: "11111111-2222-3333-4444-555555555555",
  EH_BUSINESS_ID: "555455",
  CT_ONBOARDING_PACK_ID: "5474",
  CT_CUSTOM_PUBLISHER_ID: "2505336",
  ADMIN_CONNECTEAM_CHANNEL_ID: "chan-1",
};

function render(leaveSync?: string) {
  const r = renderDeployConfig(template, leaveSync === undefined ? devVars : { ...devVars, LEAVE_SYNC: leaveSync });
  if (!r.ok) throw new Error("render failed");
  return r.config as Record<string, any>;
}

/** What a deploy built before leave existed: the template, its blanks filled in. */
function beforeLeave() {
  const t = JSON.parse(stripJsonc(template));
  const { [DATABASE_ID_KEY]: databaseId, ...vars } = devVars;
  t.d1_databases[0].database_id = databaseId;
  return { ...t, vars: { ...t.vars, ...vars } };
}

describe("the deploy config with leave off", () => {
  it.each([undefined, "", "off", "yes"])("LEAVE_SYNC=%j builds exactly what it built before leave existed", (value) => {
    expect(JSON.stringify(render(value))).toBe(JSON.stringify(beforeLeave()));
  });

  it("the template itself says nothing about leave, so off can't drift", () => {
    expect(JSON.stringify(JSON.parse(stripJsonc(template)))).not.toMatch(/leave/i);
  });
});

describe.each(["preview", "on"])("the deploy config with leave %s", (mode) => {
  it("tells the Worker the mode", () => {
    expect(render(mode).vars.LEAVE_SYNC).toBe(mode);
    expect(render(` ${mode.toUpperCase()} `).vars.LEAVE_SYNC).toBe(mode);
  });

  it("adds the leave queue, one job at a time, and its dead-letter queue", () => {
    const { producers, consumers } = render(mode).queues;
    expect(producers).toContainEqual({ binding: "LEAVE_QUEUE", queue: "eh-payroll-sync-leave-queue" });
    expect(consumers).toContainEqual({
      queue: "eh-payroll-sync-leave-queue",
      max_batch_size: 1,
      max_batch_timeout: 0,
      max_retries: 5,
      max_concurrency: 1,
      dead_letter_queue: "eh-payroll-sync-leave-dlq",
    });
    expect(consumers).toContainEqual(expect.objectContaining({ queue: "eh-payroll-sync-leave-dlq" }));
  });

  it("changes nothing else: onboarding's queues, vars, database and cron stay as they are", () => {
    const { queues, vars, ...rest } = render(mode);
    const { queues: oldQueues, vars: oldVars, ...oldRest } = beforeLeave();
    expect(rest).toEqual(oldRest);
    const { LEAVE_SYNC: _mode, ...otherVars } = vars;
    expect(otherVars).toEqual(oldVars);
    const onboarding = (list: Array<{ queue: string }>) => list.filter((q) => !q.queue.includes("leave"));
    expect(onboarding(queues.producers)).toEqual(oldQueues.producers);
    expect(onboarding(queues.consumers)).toEqual(oldQueues.consumers);
  });
});

describe("missingLeaveSecrets", () => {
  const live: LiveBinding[] = REQUIRED_SECRETS.map((name) => ({ name, type: "secret_text" }));

  it("asks for EH_WEBHOOK_SECRET only when leave isn't off", () => {
    expect(missingLeaveSecrets(live, undefined)).toEqual([]);
    expect(missingLeaveSecrets(live, "off")).toEqual([]);
    expect(missingLeaveSecrets(live, "preview")).toEqual(["EH_WEBHOOK_SECRET"]);
    expect(missingLeaveSecrets(live, "on")).toEqual(["EH_WEBHOOK_SECRET"]);
    expect(missingLeaveSecrets([...live, { name: "EH_WEBHOOK_SECRET", type: "secret_text" }], "on")).toEqual([]);
  });
});

describe("turning leave off, compared with the live Worker", () => {
  it("shows the setting that goes, so the deploy doesn't say nothing changed", () => {
    const live: LiveBinding[] = [
      { name: "EH_BUSINESS_ID", type: "plain_text", text: "555455" },
      { name: "LEAVE_SYNC", type: "plain_text", text: "on" },
    ];
    expect(compareWithLive({ databaseId: "db", vars: { EH_BUSINESS_ID: "555455" } }, live).varChanges).toEqual([
      { name: "LEAVE_SYNC", live: "on", next: "" },
    ]);
  });
});

describe("unrecognisedLeaveSync", () => {
  it("catches a typo, which would otherwise be off without a word", () => {
    expect(unrecognisedLeaveSync("preveiw")).toBe(true);
    for (const value of [undefined, "", "off", " OFF ", "preview", "on"]) expect(unrecognisedLeaveSync(value)).toBe(false);
  });
});

describe("the leave settings are wired into every deploy", () => {
  const script = readFileSync("scripts/deploy-config.ts", "utf8");
  const update = readFileSync("scripts/update.sh", "utf8");

  it("--check-live refuses a live Worker without the leave secret, unless told not to check secrets", () => {
    expect(script).toMatch(/allowMissingSecrets \? \[\] : missingLeaveSecrets\(bindings, devVars\.LEAVE_SYNC\)/);
  });

  it("update.sh creates the leave queues before it deploys, and only when the built config uses them", () => {
    const guard = update.indexOf('if grep -q ' + LEAVE_QUEUE_NAME + ' wrangler.deploy.json');
    const create = update.indexOf("queues create");
    expect(guard).toBeGreaterThan(update.indexOf("deploy:config -- --check-live"));
    expect(create).toBeGreaterThan(guard);
    expect(update.indexOf("fi\n", create)).toBeLessThan(update.indexOf("wrangler deploy --config"));
    // update.sh has its own copy of the names: this is what stops the two drifting apart.
    expect(update).toContain(`for queue in ${LEAVE_QUEUE_NAME} ${LEAVE_DLQ_NAME}; do`);
  });

  it(".dev.vars.example shows both settings, left out by default", () => {
    const example = readFileSync(".dev.vars.example", "utf8");
    expect(example).toMatch(/^# LEAVE_SYNC=/m);
    expect(example).toMatch(/^# EH_WEBHOOK_SECRET=/m);
  });
});
