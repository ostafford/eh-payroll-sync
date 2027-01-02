/** Signing a prepared release, and the key it is signed with (`npm run release:sign`, `npm run release:key`). */
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, scryptSync, sign, type KeyObject } from "node:crypto";
import { parseRelease, signedMessage, verifyRelease, type DeliveredRelease, type Release, type TrustedKeys } from "../../src/release/verify.js";
import type { BuiltRelease } from "./build-release.js";

export const KEY_NAMES: Record<keyof TrustedKeys, string> = { inUse: "the key in use", spare: "the spare key" };
export const MIN_PASSPHRASE = 12;

/** The newest release already out. */
export interface ReleasedVersion {
  number: number;
  /** The keys its pages trust, which decide whether a client can install the next one. */
  trustedKeys: TrustedKeys;
  migrations: string[];
}

export interface SignDeps {
  prepared: Omit<DeliveredRelease, "signature">;
  latest: ReleasedVersion | null;
  /** True when main was once at this commit. One from inside a merged pull request isn't enough: main may never have held its code. */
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
  const { latest } = deps;
  const release = parseRelease(manifest);
  if (!release) throw new Error("The prepared release can't be read. Run `npm run release:prepare` again.");
  if (!deps.onMain(release.commit)) throw new Error(`Release ${release.number} was built from ${release.commit.slice(0, 7)}, which isn't on main: main was never at that commit.`);
  if (latest && release.number <= latest.number) {
    throw new Error(`Release ${latest.number} is already out, so this can't be release ${release.number}. Add notes for release ${latest.number + 1}.`);
  }

  const rebuilt = await deps.rebuild(release.commit);
  const same = sameBytes(manifest, rebuilt.manifest) &&
    sameNames(files, rebuilt.files) &&
    Object.entries(rebuilt.files).every(([name, data]) => sameBytes(files[name as keyof typeof files], data));
  if (!same) {
    throw new Error("The prepared release isn't what its commit builds here. Check out main, run `npm run release:prepare`, and sign that.");
  }
  const { trustedKeys } = rebuilt;
  if (!trustedKeys.inUse || !trustedKeys.spare || trustedKeys.inUse === trustedKeys.spare) {
    throw new Error("The release must hold two different keys, one in use and a spare. See \"Making a release\" in docs/RUNBOOK.md.");
  }

  for (const line of describe(release, trustedKeys, latest)) deps.print(line);
  const signature = sign(null, signedMessage(manifest), await deps.openKey()).toString("base64");

  const delivered = { manifest, files, signature };
  const verdict = await verifyRelease(delivered, trustedKeys, latest?.number ?? null);
  if (!verdict.ok) {
    throw new Error(verdict.reason === "bad-signature" ? "That key isn't one of the two this release trusts, so no client would accept it." : verdict.message);
  }
  if (latest && !(await verifyRelease(delivered, latest.trustedKeys, latest.number)).ok) {
    throw new Error(`That key is new: pages on release ${latest.number} don't trust it yet, so they'd refuse this release. Sign with the other key.`);
  }
  deps.print(`✓ Signed release ${release.number} with ${KEY_NAMES[verdict.signedWith]}.`);
  return signature;
}

function describe(release: Release, trustedKeys: TrustedKeys, latest: ReleasedVersion | null): string[] {
  const changes = release.migrations.map((m) => m.name).filter((name) => !latest?.migrations.includes(name));
  const newKeys = (["inUse", "spare"] as const).filter((name) => latest && latest.trustedKeys[name] !== trustedKeys[name]);
  return [
    `Release ${release.number}${release.urgent ? " - URGENT" : ""}, from commit ${release.commit.slice(0, 7)} on main`,
    `  What they'll notice: ${plain(release.notice)}`,
    ...(release.notes ? release.notes.split("\n").map((line) => `  ${plain(line)}`.trimEnd()) : []),
    `  New database changes: ${changes.join(", ") || "none"}`,
    ...Object.entries(release.files).map(([name, file]) => `  ${name}  ${file?.sha256}`),
    ...newKeys.map((name) => `  ! It changes ${KEY_NAMES[name]} that clients trust, to ${trustedKeys[name]}`),
    ...(release.files["page.js"] ? [] : ["  ! It holds the sync only: there is no control panel page in it."]),
  ];
}

/** Without the characters a terminal acts on, which could hide a line from whoever is about to sign. */
function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, "");
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  return a !== undefined && Buffer.compare(a, b) === 0;
}

function sameNames(a: object, b: object): boolean {
  return Object.keys(a).sort().join() === Object.keys(b).sort().join();
}

// Slow to try passphrases against if the file is ever copied: Node's own encrypted key format isn't.
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const CIPHER = "aes-256-gcm";

/** A new signing key: the private half locked with the passphrase, and the public half for trusted-keys.json. */
export function makeKey(passphrase: string): { privateFile: string; publicKey: string } {
  const { privateKey } = generateKeyPairSync("ed25519");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv(CIPHER, scryptSync(passphrase, salt, 32, SCRYPT), iv);
  const locked = Buffer.concat([cipher.update(privateKey.export({ type: "pkcs8", format: "der" })), cipher.final()]);
  const file = { what: "eh-payroll-sync release key", salt, iv, tag: cipher.getAuthTag(), locked };
  return {
    privateFile: `${JSON.stringify(file, (_key, value) => (value?.type === "Buffer" ? Buffer.from(value.data).toString("base64") : value), 2)}\n`,
    publicKey: publicHalf(privateKey),
  };
}

export function unlockKey(privateFile: string, passphrase: string): KeyObject {
  try {
    const file = JSON.parse(privateFile) as Record<"salt" | "iv" | "tag" | "locked", string>;
    const part = (name: keyof typeof file) => Buffer.from(file[name], "base64");
    const opened = createDecipheriv(CIPHER, scryptSync(passphrase, part("salt"), 32, SCRYPT), part("iv"), { authTagLength: 16 }).setAuthTag(part("tag"));
    return createPrivateKey({ key: Buffer.concat([opened.update(part("locked")), opened.final()]), format: "der", type: "pkcs8" });
  } catch {
    throw new Error("That passphrase doesn't open this key file, or it isn't a key file.");
  }
}

function publicHalf(privateKey: KeyObject): string {
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  return Buffer.from(x!, "base64url").toString("base64");
}
