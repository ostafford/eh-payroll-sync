/**
 * `npm run person`
 *
 * Change one person after the Link list is done (#312, ADR-0021): unlink them
 * from EH, leave them out of the sync, or include them again. With nothing
 * after it, lists who is left out and who is unlinked. See
 * scripts/lib/person.ts.
 *
 * Writes only to the sync's database, through the checked config, and only
 * after a yes. EH and Connecteam are only read. Names stay on screen.
 *
 * Exit code: 0 = done, 3 = nothing was changed, 1 = it failed.
 *
 * Env (from .dev.vars or the shell): CT_API_KEY, EH_API_KEY, EH_BUSINESS_ID,
 * FIELD_MAP_CLIENT (optional).
 */
import { createInterface } from "node:readline/promises";
import { ConnecteamClient } from "../src/connecteam/client.js";
import { EhPayrollClient } from "../src/eh/client.js";
import { loadFieldMap } from "../src/mapping/loader.js";
import { need, readDevVars } from "./lib/dev-vars-file.js";
import { runPerson } from "./lib/person.js";
import { checkDeployConfig, d1, d1Script } from "./lib/remote-d1.js";

const NOTHING_CHANGED = 3;

async function confirm(question: string): Promise<boolean> {
  if (!(process.stdin.isTTY && process.stdout.isTTY)) {
    console.error("This needs a terminal, to ask you before it changes anything.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`\n${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

async function query(sql: string): Promise<unknown[]> {
  try {
    return d1(sql);
  } catch (err) {
    if (!/no such table: (unlinked_from|not_included)/.test(String(err))) throw err;
    throw new Error("The database is from before this version. Update the deployment first (./scripts/update.sh), then run this again.");
  }
}

async function main(): Promise<void> {
  const devVars = readDevVars();
  const ct = new ConnecteamClient({ apiKey: need(devVars, "CT_API_KEY") });
  const eh = new EhPayrollClient({ apiKey: need(devVars, "EH_API_KEY"), businessId: need(devVars, "EH_BUSINESS_ID") });
  const fieldMap = loadFieldMap(devVars.FIELD_MAP_CLIENT ?? process.env.FIELD_MAP_CLIENT);
  checkDeployConfig(["--allow-missing-secrets"]);
  const done = await runPerson(process.argv.slice(2), {
    users: async () => {
      const users = await ct.listUsers();
      // Status only: a response body can echo an employee's details back.
      if (users.outcome !== "ok") throw new Error(`Connecteam users -> HTTP ${users.status}`);
      return users.data;
    },
    query,
    execute: async (sql) => d1Script(sql),
    ehEmployee: async (id) => {
      const found = await eh.getEmployee(id);
      if (found.outcome !== "ok") throw new Error(`Employment Hero employee -> ${found.status === null ? "no response" : `HTTP ${found.status}`}`);
      return found.data;
    },
    confirm,
    print: (line) => console.log(line),
    now: () => Date.now(),
    fieldMap,
  });
  if (!done) process.exitCode = NOTHING_CHANGED;
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
