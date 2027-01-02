/**
 * `npm run release:sign -- <key file>`
 *
 * Signs the release waiting in release/. For the integrator only, by hand, on
 * their own computer (ADR-0020). It builds the release again from its commit on
 * main and signs only if every byte is the same. It says what it is about to
 * sign before it asks for the key's passphrase.
 */
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DeliveredRelease } from "../src/release/verify.js";
import { askPassphrase } from "./lib/ask-passphrase.js";
import { MANIFEST_FILE, RELEASE_FOLDER, SIGNATURE_FILE, buildRelease } from "./lib/build-release.js";
import { git } from "./lib/clean-copy.js";
import { releasedNumbers } from "./lib/release-tags.js";
import { signRelease, unlockKey } from "./lib/sign-release.js";

function readPrepared(): Omit<DeliveredRelease, "signature"> {
  const read = (name: string) => Uint8Array.from(readFileSync(path.join(RELEASE_FOLDER, name)));
  try {
    const names = readdirSync(RELEASE_FOLDER).filter((name) => name !== MANIFEST_FILE && name !== SIGNATURE_FILE);
    return { manifest: read(MANIFEST_FILE), files: Object.fromEntries(names.map((name) => [name, read(name)])) };
  } catch {
    throw new Error("No release is waiting. Run `npm run release:prepare` first.");
  }
}

async function main(): Promise<void> {
  const [keyFile, ...rest] = process.argv.slice(2);
  if (!keyFile || rest.length > 0) throw new Error("Say which key file to sign with: npm run release:sign -- <key file>");
  const keyText = readFileSync(keyFile, "utf8");
  const prepared = readPrepared();
  const signatureFile = path.join(RELEASE_FOLDER, SIGNATURE_FILE);
  rmSync(signatureFile, { force: true });
  git("fetch", "--quiet", "--tags", "origin", "+refs/heads/main:refs/remotes/origin/main");

  const signature = await signRelease({
    prepared,
    latestReleased: releasedNumbers(git("tag", "--list")).at(-1) ?? null,
    onMain: (commit) => {
      try {
        git("merge-base", "--is-ancestor", commit, "origin/main");
        return true;
      } catch {
        return false;
      }
    },
    rebuild: buildRelease,
    openKey: async () => unlockKey(keyText, await askPassphrase("Passphrase for this key, to sign it: ")),
    print: (line) => console.log(line),
  });
  writeFileSync(signatureFile, `${signature}\n`);
  console.log(`  The signature is in ${signatureFile}. Nothing has been published: see "Making a release" in docs/RUNBOOK.md.`);
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  console.error("Nothing was signed.");
  process.exit(1);
});
