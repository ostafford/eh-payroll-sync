/**
 * `npm run release:key -- in-use|spare <new key file>`
 *
 * Makes one of the two release keys. The private half goes in the file you
 * name, locked with a passphrase. The public half goes in
 * src/release/trusted-keys.json, to be committed. For the integrator only.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TrustedKeys } from "../src/release/verify.js";
import { askPassphrase } from "./lib/ask-passphrase.js";
import { git } from "./lib/git.js";
import { KEY_NAMES, MIN_PASSPHRASE, makeKey } from "./lib/sign-release.js";

const TRUSTED_KEYS_FILE = "src/release/trusted-keys.json";
const SLOTS: Record<string, keyof TrustedKeys> = { "in-use": "inUse", spare: "spare" };

async function main(): Promise<void> {
  const [slotName = "", keyFile, ...rest] = process.argv.slice(2);
  const slot = Object.hasOwn(SLOTS, slotName) ? SLOTS[slotName] : undefined;
  if (!slot || !keyFile || rest.length > 0) throw new Error("Use: npm run release:key -- in-use <new key file>, or the same with spare.");

  const folder = path.dirname(path.resolve(keyFile));
  if (!existsSync(folder)) throw new Error(`There is no folder ${folder}.`);
  if (!path.relative(realpathSync(git("rev-parse", "--show-toplevel")), realpathSync(folder)).startsWith("..")) {
    throw new Error("Keep the key outside this repo, so it can never be committed.");
  }
  if (existsSync(keyFile)) throw new Error(`${keyFile} is already there, and a key file is never replaced.`);

  const passphrase = await askPassphrase(`A passphrase for it, ${MIN_PASSPHRASE} characters or more: `);
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`That's shorter than ${MIN_PASSPHRASE} characters.`);
  if ((await askPassphrase("The same again: ")) !== passphrase) throw new Error("Those two weren't the same.");

  const trusted = JSON.parse(readFileSync(TRUSTED_KEYS_FILE, "utf8")) as TrustedKeys;
  const { privateFile, publicKey } = makeKey(passphrase);
  writeFileSync(keyFile, privateFile, { mode: 0o600, flag: "wx" });
  const replaced = trusted[slot] !== null;
  // If this write fails the new key file is useless, and deleting it is safe: nothing trusts it yet.
  writeFileSync(TRUSTED_KEYS_FILE, `${JSON.stringify({ ...trusted, [slot]: publicKey }, null, 2)}\n`);
  console.log(`✓ ${keyFile} is now ${KEY_NAMES[slot]}. ${TRUSTED_KEYS_FILE} holds its public half: commit that, never the key file.`);
  if (replaced) console.log('! It replaces a key clients may still rely on: see "If a release key is lost or copied" in docs/RUNBOOK.md.');
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  console.error("No client will trust a new key from this run, so delete its file if there is one.");
  process.exit(1);
});
