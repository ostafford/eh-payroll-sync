/** The runbook's leave parts. The leave queues aren't in wrangler.jsonc, so runbook-teardown.test.ts can't see them. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { LEAVE_DLQ_NAME, LEAVE_QUEUE_NAME } from "../src/leave/settings.js";

const runbook = readFileSync("docs/RUNBOOK.md", "utf8");
const section = (heading: string) => runbook.split(/^(?=## )/m).find((one) => one.startsWith(`## ${heading}`)) ?? "";
const QUEUES = [LEAVE_QUEUE_NAME, LEAVE_DLQ_NAME];

describe("the runbook on leave balances", () => {
  const teardown = section("Tearing down");
  const leave = section("Leave balances");

  it("tears the leave queues down: consumers off, then the Worker, then the queues", () => {
    const worker = teardown.search(/wrangler delete eh-payroll-sync(?! --dry-run)/);
    for (const queue of QUEUES) {
      const consumer = teardown.indexOf(`wrangler queues consumer remove ${queue} eh-payroll-sync`);
      expect(consumer).toBeGreaterThan(-1);
      expect(consumer).toBeLessThan(worker);
      expect(teardown.indexOf(`wrangler queues delete ${queue}`)).toBeGreaterThan(worker);
    }
  });

  it("takes the EH webhook out before the Worker goes", () => {
    const remove = teardown.indexOf("npm run leave:webhook -- --remove");
    expect(remove).toBeGreaterThan(-1);
    expect(remove).toBeLessThan(teardown.search(/wrangler delete eh-payroll-sync/));
  });

  it("covers each command, and names both queues where leave is turned off", () => {
    const scripts = Object.keys(JSON.parse(readFileSync("package.json", "utf8")).scripts).filter((name) => name.startsWith("leave:"));
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) expect(leave).toContain(`npm run ${script}`);
    for (const queue of QUEUES) expect(leave).toContain(`wrangler queues delete ${queue}`);
  });

  it("lists what the two leave tables hold", () => {
    const stored = section("What is never stored or logged");
    for (const table of ["leave_person", "leave_alert"]) expect(stored).toContain(`\`${table}\``);
  });
});
