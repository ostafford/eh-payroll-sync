/**
 * `npm run leave:webhook [-- --remove]`
 *
 * Registers the deployed sync's leave webhook in EH, or updates it if it's
 * there. `--remove` takes it out. Run it after deploying with leave balances
 * in preview or on (docs/RUNBOOK.md).
 *
 * Env (.dev.vars or the shell): EH_API_KEY, EH_BUSINESS_ID, EH_WEBHOOK_SECRET.
 */
import { execFileSync } from "node:child_process";
import { need, readDevVars } from "./lib/dev-vars-file.js";
import { registerLeaveWebhook, removeLeaveWebhook } from "./lib/leave-webhook.js";

async function main(): Promise<void> {
  const unknown = process.argv.slice(2).filter((arg) => arg !== "--remove");
  if (unknown.length > 0) throw new Error(`Unknown option ${unknown.join(" ")}. The only one is --remove.`);
  const devVars = readDevVars();
  const eh = { ehApiKey: need(devVars, "EH_API_KEY"), ehBusinessId: need(devVars, "EH_BUSINESS_ID") };
  if (process.argv.includes("--remove")) {
    const removed = await removeLeaveWebhook({ ...eh, workerUrl: workerUrl() });
    console.log(removed > 0 ? "✓ EH no longer sends leave changes to the sync." : "EH had no leave webhook for this sync.");
    return;
  }
  const secret = need(devVars, "EH_WEBHOOK_SECRET");
  const result = await registerLeaveWebhook({ ...eh, secret, workerUrl: workerUrl() });
  console.log(`✓ The leave webhook is ${result} in EH, and the sync takes its deliveries.`);
}

/** The same address the setup wizard uses for Connecteam's webhook. */
function workerUrl(): string {
  const url = execFileSync("npm", ["run", "--silent", "workers-subdomain", "--", "--print-url"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
  if (!/^https:\/\/[a-z0-9.-]+\.workers\.dev$/i.test(url)) throw new Error("Couldn't work out the sync's address (see above).");
  return url;
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
