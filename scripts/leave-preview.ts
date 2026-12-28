/**
 * `npm run leave:preview`
 *
 * Shows each linked person's leave balances now, and what the sync would set.
 * It writes nothing. Run it in preview, before turning leave balances on, and
 * just before and after a pay run is finalised (docs/RUNBOOK.md).
 *
 * It lists names and hours, so don't save or paste its output anywhere public.
 *
 * Exit code: 0 = shown, 1 = someone, or everyone, couldn't be read.
 * Env (.dev.vars or the shell): CT_API_KEY, EH_API_KEY, EH_BUSINESS_ID,
 * CT_CUSTOM_PUBLISHER_ID.
 */
import { ConnecteamClient } from "../src/connecteam/client.js";
import { LeaveConnecteamClient } from "../src/leave/connecteam.js";
import { LeaveEhClient } from "../src/leave/eh.js";
import { LEAVE_TYPES_FILE, checkLeaveTypesFile, readLeaveTypes } from "../src/leave/leave-types.js";
import { LEAVE_PEOPLE_SQL, toPeople } from "../src/leave/people.js";
import { need, readDevVars, readIfThere } from "./lib/dev-vars-file.js";
import { leavePreview } from "./lib/leave-preview.js";
import { checkDeployConfig, d1 } from "./lib/remote-d1.js";

async function main(): Promise<void> {
  const devVars = readDevVars();
  const apiKey = need(devVars, "CT_API_KEY");
  const eh = new LeaveEhClient({ apiKey: need(devVars, "EH_API_KEY"), businessId: need(devVars, "EH_BUSINESS_ID") });
  const text = readIfThere(LEAVE_TYPES_FILE);
  const { problems } = checkLeaveTypesFile(text);
  if (text === undefined || problems.length > 0) throw new Error([...problems, "Run `npm run leave:check` first."].join("\n  "));

  checkDeployConfig(["--allow-missing-secrets"]);
  const people = toPeople(readPeople());
  if (people.length === 0) throw new Error("Nobody is linked to an EH employee yet, so there's nothing to show.");
  const users = await new ConnecteamClient({ apiKey, customPublisherId: Number(need(devVars, "CT_CUSTOM_PUBLISHER_ID")) }).listUsers();
  if (users.outcome !== "ok") throw new Error("Connecteam's users couldn't be read.");

  const { lines, complete } = await leavePreview({
    people,
    names: new Map(users.data.map((user) => [user.userId, `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || `Connecteam user ${user.userId}`])),
    ct: new LeaveConnecteamClient({ apiKey }),
    eh,
    types: readLeaveTypes(JSON.parse(text)).types,
    now: Date.now(),
    onProgress: (done) => console.error(`Read ${done} of ${people.length} people…`),
  });
  console.log(["", ...lines, "", "Nothing was changed in Connecteam."].join("\n"));
  if (!complete) process.exitCode = 1;
}

function readPeople(): unknown[] {
  try {
    return d1(LEAVE_PEOPLE_SQL);
  } catch (error) {
    if (String(error).includes("no such table")) {
      throw new Error("The live database doesn't have the leave tables yet. Set LEAVE_SYNC=preview and deploy first.");
    }
    throw error;
  }
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
