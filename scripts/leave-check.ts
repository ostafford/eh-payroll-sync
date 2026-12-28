/**
 * `npm run leave:check`
 *
 * Read-only. Lists both systems' leave types to choose from, then checks
 * clients/self/leave-types.json against them, and that the EH key can read
 * leave and pay runs. Run it before turning leave balances on (docs/RUNBOOK.md).
 *
 * Exit code: 0 = ready, 1 = something to fix, or a system couldn't be read.
 * Env (.dev.vars or the shell): CT_API_KEY, EH_API_KEY, EH_BUSINESS_ID.
 */
import { LeaveConnecteamClient } from "../src/leave/connecteam.js";
import { LeaveEhClient } from "../src/leave/eh.js";
import { LEAVE_TYPES_FILE } from "../src/leave/leave-types.js";
import { need, readDevVars, readIfThere } from "./lib/dev-vars-file.js";
import { CONFIRM_BY_HAND, checkLeaveSetup } from "./lib/leave-check.js";

async function main(): Promise<void> {
  const devVars = readDevVars();
  const { problems, listing, mapped } = await checkLeaveSetup({
    fileText: readIfThere(LEAVE_TYPES_FILE),
    ct: new LeaveConnecteamClient({ apiKey: need(devVars, "CT_API_KEY") }),
    eh: new LeaveEhClient({ apiKey: need(devVars, "EH_API_KEY"), businessId: need(devVars, "EH_BUSINESS_ID") }),
  });
  for (const line of listing) console.log(line);
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (problems.length === 0) console.log(`✓ ${mapped} leave type${mapped === 1 ? "" : "s"} checked against Connecteam and EH, and EH's leave and pay runs can be read.`);
  for (const line of CONFIRM_BY_HAND) console.log(line);
  if (problems.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
