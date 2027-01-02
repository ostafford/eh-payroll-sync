/**
 * Decides whether a release really comes from the integrator (ADR-0020). The
 * control panel runs this before it installs one, and `npm run release:sign`
 * runs it on what it has just signed.
 *
 * Keep the order: nothing in the release is read until its signature holds.
 */
import { z } from "zod";

type Bytes = Uint8Array<ArrayBuffer>;

const builtFileSchema = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  compatibilityDate: z.string(),
  compatibilityFlags: z.array(z.string()),
});

const releaseSchema = z.object({
  /** Goes up only when an older page could misread the file, so it refuses it instead. */
  format: z.literal(1),
  product: z.literal("eh-payroll-sync"),
  number: z.number().int().positive(),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  urgent: z.boolean(),
  /** "What you'll notice", in a line. */
  notice: z.string().min(1),
  notes: z.string(),
  files: z.object({
    "sync.js": builtFileSchema,
    /** Left out until the control panel exists (#307). */
    "page.js": builtFileSchema.optional(),
  }),
  migrations: z.array(z.object({ name: z.string(), sql: z.string() })),
});

export type Release = z.infer<typeof releaseSchema>;
export type BuiltFileName = keyof Release["files"];

/** Public keys: 32 bytes each, in base64. Null until the integrator makes them. */
export interface TrustedKeys {
  inUse: string | null;
  spare: string | null;
}

/** A release as downloaded, nothing about it trusted yet. */
export interface DeliveredRelease {
  manifest: Bytes;
  signature: string | null;
  files: Partial<Record<BuiltFileName, Bytes>>;
}

export type Refusal = "no-signature" | "bad-signature" | "unreadable" | "changed-file" | "older";

export type Verdict =
  | { ok: true; release: Release; signedWith: keyof TrustedKeys }
  | { ok: false; reason: Refusal; message: string };

/** What is signed: the manifest behind a fixed line, so a signature made for anything else never fits. */
export function signedMessage(manifest: Bytes): Bytes {
  const line = new TextEncoder().encode("eh-payroll-sync release\n");
  const message = new Uint8Array(line.length + manifest.length);
  message.set(line);
  message.set(manifest, line.length);
  return message;
}

/** `runningNumber` is the release installed now, or null when none is. */
export async function verifyRelease(
  delivered: DeliveredRelease,
  trusted: TrustedKeys,
  runningNumber: number | null,
): Promise<Verdict> {
  const refuse = (reason: Refusal, message: string): Verdict => ({ ok: false, reason, message });

  if (!delivered.signature?.trim()) return refuse("no-signature", "This release isn't signed.");
  const signedWith = await signer(delivered.manifest, delivered.signature.trim(), trusted);
  if (!signedWith) return refuse("bad-signature", "This release wasn't signed by the integrator, or was changed afterwards.");

  const release = parseRelease(delivered.manifest);
  if (!release) return refuse("unreadable", "This release is signed, but this version can't read it.");

  for (const [name, expected] of Object.entries(release.files)) {
    if (!expected) continue;
    const file = delivered.files[name as BuiltFileName];
    if (!file || (await sha256(file)) !== expected.sha256) {
      return refuse("changed-file", `${name} isn't the file that was signed.`);
    }
  }
  const unsigned = Object.keys(delivered.files).find((name) => !Object.hasOwn(release.files, name));
  if (unsigned) return refuse("changed-file", `${unsigned} isn't part of what was signed.`);
  if (runningNumber !== null && release.number < runningNumber) {
    return refuse("older", `This is release ${release.number}, older than release ${runningNumber}, which is running now.`);
  }
  return { ok: true, release, signedWith };
}

/** The release a manifest describes, or null. Says nothing about who made it: see {@link verifyRelease}. */
export function parseRelease(manifest: Bytes): Release | null {
  try {
    return releaseSchema.parse(JSON.parse(new TextDecoder().decode(manifest)));
  } catch {
    return null;
  }
}

export async function sha256(data: Bytes): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signer(manifest: Bytes, signature: string, trusted: TrustedKeys): Promise<keyof TrustedKeys | null> {
  const signatureBytes = fromBase64(signature);
  if (signatureBytes?.length !== 64) return null;
  for (const name of ["inUse", "spare"] as const) {
    const raw = fromBase64(trusted[name] ?? "");
    if (raw?.length !== 32) continue;
    const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
    if (await crypto.subtle.verify("Ed25519", key, signatureBytes, signedMessage(manifest))) return name;
  }
  return null;
}

function fromBase64(text: string): Bytes | null {
  try {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
