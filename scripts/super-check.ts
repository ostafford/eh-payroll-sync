/**
 * `npm run super-check`
 *
 * Read-only. Lists, by id only, each Linked employee whose super in Connecteam
 * may never have reached EH (#266): EH holds no fund for them, or a different
 * one. Run it once after updating to the release that fixed it. See
 * scripts/lib/super-check.ts.
 *
 * Reads the live database through the checked config, as the preflight does.
 *
 * Exit code: 0 = nobody to look at, 2 = someone needs a look, 1 = the check
 * itself failed.
 *
 * Env (from .dev.vars or the shell): CT_API_KEY, EH_API_KEY, EH_BUSINESS_ID.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ConnecteamClient } from "../src/connecteam/client.js";
import { EhPayrollClient } from "../src/eh/client.js";
import { loadFieldMap } from "../src/mapping/loader.js";
import type { ConnecteamUser } from "../src/mapping/apply.js";
import { checkDeployConfig, d1 } from "./lib/remote-d1.js";
import { needsLook, renderSuperCheck, superCheck, type LinkedPair } from "./lib/super-check.js";

// --- env -----------------------------------------------------------------

function loadDevVars(): void {
  try {
    const path = fileURLToPath(new URL("../.dev.vars", import.meta.url));
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq === -1) continue;
      const k = t.slice(0, eq).trim();
      if (!(k in process.env)) process.env[k] = t.slice(eq + 1).trim().replace(/\r$/, "");
    }
  } catch {
    /* no .dev.vars - rely on the shell env */
  }
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set (in .dev.vars or the shell)`);
  return v;
}

// --- main ----------------------------------------------------------------

const LINKED_SQL = "SELECT ct_user_id AS ctUserId, eh_employee_id AS ehEmployeeId FROM employee_map WHERE linked_at IS NOT NULL ORDER BY ct_user_id";

async function main(): Promise<void> {
  loadDevVars();
  const fieldMap = loadFieldMap(process.env.FIELD_MAP_CLIENT);
  if (!fieldMap.rules?.super) {
    console.log("The field map has no super rule, so the sync never sends super. Nothing to check.");
    return;
  }
  const ct = new ConnecteamClient({ apiKey: need("CT_API_KEY") });
  const eh = new EhPayrollClient({ apiKey: need("EH_API_KEY"), businessId: need("EH_BUSINESS_ID") });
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
