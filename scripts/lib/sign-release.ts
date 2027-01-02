/** Signing a prepared release, and the key it is signed with (`npm run release:sign`, `npm run release:key`). */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { parseRelease, signedMessage, verifyRelease, type DeliveredRelease, type Release, type TrustedKeys } from "../../src/release/verify.js";
import type { BuiltRelease } from "./build-release.js";

export const KEY_NAMES: Record<keyof TrustedKeys, string> = { inUse: "the key in use", spare: "the spare key" };
export const MIN_PASSPHRASE = 12;

export interface SignDeps {
  prepared: Omit<DeliveredRelease, "signature">;
  /** The number of the newest release already out, or null. */
  latestReleased: number | null;
  /** True when the commit is on main as GitHub has it. */
  onMain: (commit: string) => boolean;
  /** Builds the release again from its commit. */
  rebuild: (commit: string) => Promise<BuiltRelease>;
  /** Opens the integrator's private key, which asks for its passphrase. */
  openKey: () => Promise<KeyObject>;
  print: (line: string) => void;
}

/** Returns the signature. Throws, having signed nothing, when the release isn't exactly what main builds. */
export async function signRelease(deps: SignDeps): Promise<string> {
  const { manifest, files } = deps.prepared;
  const release = parseRelease(manifest);
  if (!release) throw new Error("The prepared release can't be read. Run `npm run release:prepare` again.");
  if (!deps.onMain(release.commit)) throw new Error(`Release ${release.number} was built from ${release.commit.slice(0, 7)}, which isn't on main.`);
  if (deps.latestReleased !== null && release.number <= deps.latestReleased) {
    throw new Error(`Release ${deps.latestReleased} is already out, so this can't be release ${release.number}. Add notes for release ${deps.latestReleased + 1}.`);
  }

  const rebuilt = await deps.rebuild(release.commit);
  const same = sameBytes(manifest, rebuilt.manifest) &&
    sameNames(files, rebuilt.files) &&
    Object.entries(rebuilt.files).every(([name, data]) => sameBytes(files[name as keyof typeof files], data));
  if (!same) {
    throw new Error("The prepared release isn't what its commit builds here. Check out main, run `npm ci`, then `npm run release:prepare`, and sign that.");
  }
  const { trustedKeys } = rebuilt;
  if (!trustedKeys.inUse || !trustedKeys.spare || trustedKeys.inUse === trustedKeys.spare) {
    throw new Error("The release must hold two different keys, one in use and a spare. See \"Making a release\" in docs/RUNBOOK.md.");
  }

  for (const line of describe(release)) deps.print(line);
  const signature = sign(null, signedMessage(manifest), await deps.openKey()).toString("base64");

  // Checked the way a client's page will.
  const verdict = await verifyRelease({ manifest, files, signature }, trustedKeys, deps.latestReleased);
  if (!verdict.ok) {
    throw new Error(verdict.reason === "bad-signature" ? "That key isn't one of the two this release trusts, so no client would accept it." : verdict.message);
  }
  deps.print(`✓ Signed release ${release.number} with ${KEY_NAMES[verdict.signedWith]}.`);
  return signature;
}

function describe(release: Release): string[] {
  const files = Object.entries(release.files).map(([name, file]) => `  ${name}  ${file?.sha256}`);
  return [
    `Release ${release.number}${release.urgent ? " - URGENT" : ""}, from commit ${release.commit.slice(0, 7)} on main`,
    `  What they'll notice: ${release.notice}`,
    ...(release.notes ? release.notes.split("\n").map((line) => `  ${line}`.trimEnd()) : []),
    `  Database changes it carries: ${release.migrations.length}, the newest ${release.migrations.at(-1)?.name ?? "none"}`,
    ...files,
    ...(release.files["page.js"] ? [] : ["  ! It holds the sync only: there is no control panel page in it."]),
  ];
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  return a !== undefined && Buffer.compare(a, b) === 0;
}

function sameNames(a: object, b: object): boolean {
  return Object.keys(a).sort().join() === Object.keys(b).sort().join();
}

/** A new signing key: the private half locked with the passphrase, and the public half for trusted-keys.json. */
export function makeKey(passphrase: string): { privatePem: string; publicKey: string } {
  const { privateKey } = generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }) as string,
    publicKey: publicHalf(privateKey),
  };
}

export function unlockKey(privatePem: string, passphrase: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: privatePem, passphrase });
  } catch {
    throw new Error("That passphrase doesn't open this key file, or it isn't a key file.");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error("That isn't a release key. `npm run release:key` makes one.");
  return key;
}

function publicHalf(privateKey: KeyObject): string {
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  return Buffer.from(x!, "base64url").toString("base64");
}
