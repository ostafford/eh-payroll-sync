/** Builds a release from one commit. The same commit always gives the same bytes, which is how signing checks it. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { unstable_readConfig } from "wrangler";
import { sha256, type BuiltFileName, type DeliveredRelease, type Release, type TrustedKeys } from "../../src/release/verify.js";
import { inCleanCopy } from "./clean-copy.js";
import { latestNumber, parseReleaseNotes } from "./release-notes.js";

/** Where a prepared release waits to be signed. */
export const RELEASE_FOLDER = "release";
export const MANIFEST_FILE = "release.json";
export const SIGNATURE_FILE = "release.sig";

/** What each file is built from. The control panel's page joins as "page.js" (#307). */
const SOURCES: Partial<Record<BuiltFileName, string>> = { "sync.js": "wrangler.jsonc" };

export interface BuiltRelease {
  manifest: Uint8Array<ArrayBuffer>;
  files: DeliveredRelease["files"];
  /** The keys the page in this release will trust. */
  trustedKeys: TrustedKeys;
}

export async function buildRelease(commit: string): Promise<BuiltRelease> {
  return inCleanCopy(commit, async (folder) => {
    const read = (name: string) => readFileSync(path.join(folder, name), "utf8");
    const list = (name: string) => (existsSync(path.join(folder, name)) ? readdirSync(path.join(folder, name)) : []);

    const number = latestNumber(list("release-notes"));
    if (number === null) throw new Error("No release has notes yet. Copy release-notes/TEMPLATE.md to release-notes/1.md, fill it in and commit it.");
    const notes = parseReleaseNotes(number, read(`release-notes/${number}.md`));

    const files: DeliveredRelease["files"] = {};
    const described: Partial<Release["files"]> = {};
    for (const [name, config] of Object.entries(SOURCES) as Array<[BuiltFileName, string]>) {
      const { compatibility_date, compatibility_flags } = unstable_readConfig({ config: path.join(folder, config) });
      if (!compatibility_date) throw new Error(`${config} has no compatibility_date.`);
      const built = bundle(folder, config);
      files[name] = built;
      described[name] = { sha256: await sha256(built), compatibilityDate: compatibility_date, compatibilityFlags: compatibility_flags };
    }

    const release = {
      format: 1,
      product: "eh-payroll-sync",
      ...notes,
      commit,
      files: described as Release["files"],
      migrations: list("migrations").filter((name) => name.endsWith(".sql")).sort().map((name) => ({ name, sql: read(`migrations/${name}`) })),
    } satisfies Release;
    return {
      manifest: new TextEncoder().encode(`${JSON.stringify(release, null, 2)}\n`),
      files,
      trustedKeys: JSON.parse(read("src/release/trusted-keys.json")) as TrustedKeys,
    };
  });
}

/** What `wrangler deploy` would upload, without uploading it. */
function bundle(folder: string, config: string): Uint8Array<ArrayBuffer> {
  const out = path.join(folder, "built");
  rmSync(out, { recursive: true, force: true });
  try {
    execFileSync("npx", ["--no-install", "wrangler", "deploy", "--dry-run", "--config", config, "--outdir", out], {
      cwd: folder,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
  } catch (e) {
    const { stdout, stderr } = e as { stdout?: string; stderr?: string };
    throw new Error(`The build failed.\n${stdout ?? ""}${stderr ?? ""}`);
  }
  const files = readdirSync(out).filter((name) => name !== "README.md" && !name.endsWith(".map"));
  if (files.length !== 1) throw new Error(`The build made ${files.join(", ") || "nothing"}, but a release holds one file.`);
  return Uint8Array.from(readFileSync(path.join(out, files[0]!)));
}

/** Replaces whatever release was waiting, its signature included. */
export function writeRelease({ manifest, files }: BuiltRelease): void {
  rmSync(RELEASE_FOLDER, { recursive: true, force: true });
  mkdirSync(RELEASE_FOLDER);
  writeFileSync(path.join(RELEASE_FOLDER, MANIFEST_FILE), manifest);
  for (const [name, data] of Object.entries(files)) writeFileSync(path.join(RELEASE_FOLDER, name), data);
}
