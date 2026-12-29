/**
 * `npm run super-check`
 *
 * Read-only. Lists, by id only, each Linked employee whose super in Connecteam
 * may never have reached EH (#266): EH holds no fund for them, or a different
 * one, or theirs is self-managed and can't be compared. Run it once after updating to the release that fixed it. See
 * scripts/lib/super-check.ts.
 *
 * Reads the live database through the checked config, as the preflight does.
 *
 * Exit code: 0 = nobody to look at, 2 = someone needs a look, 1 = the check
 * itself failed.
 *
 * Env (from .dev.vars or the shell): CT_API_KEY, EH_API_KEY, EH_BUSINESS_ID.
 */
import { ConnecteamClient } from "../src/connecteam/client.js";
import { EhPayrollClient } from "../src/eh/client.js";
import { loadFieldMap } from "../src/mapping/loader.js";
import type { ConnecteamUser } from "../src/mapping/apply.js";
import { need, readDevVars } from "./lib/dev-vars-file.js";
import { checkDeployConfig, d1 } from "./lib/remote-d1.js";
import { needsLook, renderSuperCheck, superCheck, type LinkedPair } from "./lib/super-check.js";

// --- main ----------------------------------------------------------------

const LINKED_SQL = "SELECT ct_user_id AS ctUserId, eh_employee_id AS ehEmployeeId FROM employee_map WHERE linked_at IS NOT NULL ORDER BY ct_user_id";

async function main(): Promise<void> {
  const devVars = readDevVars();
  const fieldMap = loadFieldMap(devVars.FIELD_MAP_CLIENT ?? process.env.FIELD_MAP_CLIENT);
  if (!fieldMap.rules?.super) {
    console.log("The field map has no super rule, so the sync never sends super. Nothing to check.");
    return;
  }
  const ct = new ConnecteamClient({ apiKey: need(devVars, "CT_API_KEY") });
  const eh = new EhPayrollClient({ apiKey: need(devVars, "EH_API_KEY"), businessId: need(devVars, "EH_BUSINESS_ID") });
  checkDeployConfig(["--allow-missing-secrets"]);
  const linked = (d1(LINKED_SQL) as Array<{ ctUserId: number; ehEmployeeId: string | number | null }>).map(
    (r): LinkedPair => ({ ctUserId: r.ctUserId, ehEmployeeId: r.ehEmployeeId === null ? null : String(r.ehEmployeeId) }),
  );
  const users = await ct.listUsers();
  // Status only: a response body can echo an employee's details back.
  if (users.outcome !== "ok") throw new Error(`Connecteam users -> HTTP ${users.status}`);

  const result = await superCheck({
    linked,
    users: users.data as unknown as ConnecteamUser[],
    fieldMap,
    readFunds: async (id) => {
      const funds = await eh.listSuperFunds(id);
      return funds.outcome === "ok" ? funds.data : null;
    },
  });
  console.log(renderSuperCheck(result));
  if (needsLook(result)) process.exitCode = 2;
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
