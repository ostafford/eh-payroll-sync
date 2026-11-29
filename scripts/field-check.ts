/**
 * `npm run field-check`
 *
 * The wizard's "Connecteam field check" stage (#63, #112): one table of every
 * field the sync needs, the client's Connecteam field for it and a status,
 * grouped by area. In a terminal it then lets you fix each problem, or change
 * any row by number (pick another field, create one, skip it, map dropdown
 * options), and saves the choices to clients/self/field-picks.json.
 *
 * Not in a terminal, or with `-- --check-only`, it prints the table with why +
 * how to fix each problem, and asks nothing.
 *
 * Exit code: 0 = fine (warnings allowed), 2 = a required field is missing, the
 * wrong type or still to be created (the wizard stops), 1 = the check failed.
 * Colour only on a terminal, and never with NO_COLOR set.
 *
 * `-- --fields-file <path>` rehearses against saved field definitions instead
 * (e.g. test/fixtures/first-client-fields.json): no API key, nothing sent, and
 * the choices go to a scratch file, not clients/self.
 *
 * Reads field DEFINITIONS, and changes nothing in Connecteam ("create" is
 * done by create-fields, the wizard's next step). The one exception: a field
 * picked as the EH External ID is checked against EH's data (#228), with one
 * read of every Connecteam user and one of EH's employee list. Only counts
 * are shown, never a value.
 *
 * Env (from .dev.vars or the shell): CT_API_KEY; EH_API_KEY for the EH
 * External ID check, with EH_BUSINESS_ID, or else the one business the key
 * can see (as discover does). Without them it says it couldn't check.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkFields, renderFieldCheck } from "./lib/field-check.js";
import { reviewFields } from "./lib/field-picker.js";
import { loadFieldPicks, saveFieldPicks } from "./lib/field-picks.js";
import { fieldSource, rehearsalBanner } from "./lib/field-source.js";
import { countIdField, type IdFieldCounts } from "./lib/id-field-check.js";
import { ConnecteamClient } from "../src/connecteam/client.js";
import { EhPayrollClient } from "../src/eh/client.js";
import { payrollIdOf, type ConnecteamUser } from "../src/mapping/apply.js";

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

// --- HTTP ------------------------------------------------------------------

async function ctGet(path: string): Promise<any> {
  const r = await fetch(`https://api.connecteam.com${path}`, {
    headers: { "X-API-KEY": process.env.CT_API_KEY!, accept: "application/json" },
  });
  if (!r.ok) throw new Error(`Connecteam GET ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
}

// --- the EH External ID data check (#228) ---------------------------------

type IdFieldCheck = (fieldId: number) => Promise<IdFieldCounts | { unavailable: string }>;

/**
 * The business to check against: EH_BUSINESS_ID, else the only one the key
 * can see. The wizard asks for the business ID later (Field map stage), and
 * discover takes the key's business the same way.
 */
async function ehBusinessId(apiKey: string): Promise<string> {
  if (process.env.EH_BUSINESS_ID) return process.env.EH_BUSINESS_ID;
  const r = await fetch("https://api.yourpayroll.com.au/api/v2/business", {
    headers: { authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`, accept: "application/json" },
  });
  if (!r.ok) throw new Error(`Employment Hero businesses -> HTTP ${r.status}`);
  const body: any = await r.json();
  const list: any[] = Array.isArray(body) ? body : (body?.businesses ?? []);
  if (list.length !== 1) throw new Error(`the Employment Hero key sees ${list.length} businesses, so set EH_BUSINESS_ID in .dev.vars`);
  return String(list[0].id);
}

/** Each list is read once per run, however many fields are tried. Statuses only in errors: a body can echo details. */
function liveIdFieldCheck(): IdFieldCheck {
  let users: Promise<ConnecteamUser[] | string> | undefined;
  let eh: Promise<Array<{ id: unknown; externalId?: unknown }> | string> | undefined;
  return async (fieldId) => {
    const apiKey = process.env.EH_API_KEY;
    if (!apiKey) return { unavailable: "the Employment Hero API key isn't set yet" };
    let businessId: string;
    try {
      businessId = await ehBusinessId(apiKey);
    } catch (err) {
      return { unavailable: String(err instanceof Error ? err.message : err) };
    }
    users ??= new ConnecteamClient({ apiKey: process.env.CT_API_KEY! })
      .listUsers()
      .then((r) => (r.outcome === "ok" ? (r.data as unknown as ConnecteamUser[]) : `Connecteam users -> HTTP ${r.status}`));
    eh ??= new EhPayrollClient({ businessId, apiKey })
      .listEmployees()
      .then((r) =>
        r.outcome === "ok"
          ? r.data.map((e) => ({ id: e.id, externalId: e.externalId }))
          : `Employment Hero employee list -> ${r.status === null ? "no response" : `HTTP ${r.status}`}`,
      );
    const [u, e] = await Promise.all([users, eh]);
    if (typeof u === "string") return { unavailable: u };
    if (typeof e === "string") return { unavailable: e };
    return countIdField(u.filter((x) => !x.isArchived).map((x) => payrollIdOf(x, { customFieldId: fieldId })), e);
  };
}

// --- prompts -------------------------------------------------------------

async function interactive(raw: any[], path: string, color: boolean, checkIdField?: IdFieldCheck): Promise<ReturnType<typeof checkFields>> {
  // Read lines through the async iterator: it buffers, so answers typed (or
  // piped) ahead of a prompt aren't lost the way `rl.question` loses them.
  const rl = createInterface({ input: process.stdin, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  const before = loadFieldPicks(path);
  const picks = await reviewFields(raw, before, {
    ask: async (prompt) => {
      process.stdout.write(prompt);
      const next = await lines.next();
      if (next.done) throw new Error("input ended before every question was answered");
      return next.value;
    },
    print: (...out) => out.forEach((l) => console.log(l)),
    color,
    checkIdField:
      checkIdField ?? (async () => ({ unavailable: "this rehearsal reads saved field definitions, not live data" })),
  });
  rl.close();

  const changed = Object.keys(picks).filter((k) => JSON.stringify(picks[k]) !== JSON.stringify(before[k])).length;
  if (changed) saveFieldPicks(path, picks);
  console.log(changed ? `\nSaved ${changed} choice(s) to ${path}.` : "\nNothing new to save.");
  return checkFields(raw, picks);
}

// --- main --------------------------------------------------------------

async function main(): Promise<void> {
  const source = fieldSource(process.argv);
  loadDevVars();
  if (source.fieldsFile) console.log(rehearsalBanner(source));
  else if (!process.env.CT_API_KEY) throw new Error("CT_API_KEY must be set (in .dev.vars or the shell)");

  const raw = await source.load(ctGet);
  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const ask = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.argv.includes("--check-only");
  const rows = ask
    ? await interactive(raw, source.picksPath, color, source.fieldsFile ? undefined : liveIdFieldCheck())
    : checkFields(raw, loadFieldPicks(source.picksPath));
  if (!ask) console.log(renderFieldCheck(rows, { color }));
  if (rows.some((r) => r.blocking)) process.exitCode = 2;
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
