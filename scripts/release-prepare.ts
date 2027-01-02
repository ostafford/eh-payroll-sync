/**
 * `npm run release:prepare`
 *
 * Builds the release that the newest file in release-notes/ describes, from the
 * commit checked out here, into release/. Needs no key, so an agent or CI may
 * run it. Only `npm run release:sign` can finish it (ADR-0020).
 */
import { parseRelease } from "../src/release/verify.js";
import { RELEASE_FOLDER, buildRelease, writeRelease } from "./lib/build-release.js";
import { git } from "./lib/clean-copy.js";

async function main(): Promise<void> {
  if (git("status", "--porcelain")) console.log("! Changes that aren't committed are left out.");
  const built = await buildRelease(git("rev-parse", "HEAD"));
  writeRelease(built);
  const release = parseRelease(built.manifest);
  if (!release) throw new Error("The release that was built can't be read back.");
  console.log(`✓ Release ${release.number} is in ${RELEASE_FOLDER}/, not signed yet. The integrator signs it with: npm run release:sign -- <key file>`);
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
