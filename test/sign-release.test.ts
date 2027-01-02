/** Signing a prepared release. The keys here are made for each run and thrown away. */
import { describe, expect, it } from "vitest";
import { makeKey, signRelease, unlockKey, type SignDeps } from "../scripts/lib/sign-release.js";
import { sha256, verifyRelease } from "../src/release/verify.js";

const PASS = "made up passphrase";
const inUse = makeKey(PASS);
const spare = makeKey(PASS);
const trustedKeys = { inUse: inUse.publicKey, spare: spare.publicKey };
const bytes = (text: string) => new TextEncoder().encode(text);

async function setup(opts: { key?: string; change?: object; deps?: Partial<SignDeps>; trusted?: typeof trustedKeys | { inUse: string; spare: null } } = {}) {
  const files = { "sync.js": bytes("sync code") };
  const manifest = bytes(JSON.stringify({
    format: 1, product: "eh-payroll-sync", number: 7, commit: "abc1234".padEnd(40, "0"), urgent: false,
    notice: "Nothing looks different.", notes: "Leave balances load faster.",
    files: { "sync.js": { sha256: await sha256(files["sync.js"]), compatibilityDate: "2026-08-15", compatibilityFlags: [] } },
    migrations: [{ name: "0001_init.sql", sql: "" }],
    ...opts.change,
  }));
  const printed: string[] = [];
  let asked = false;
  const deps: SignDeps = {
    prepared: { manifest, files },
    latestReleased: 6,
    onMain: () => true,
    rebuild: async () => ({ manifest, files, trustedKeys: opts.trusted ?? trustedKeys }),
    openKey: async () => {
      asked = true;
      return unlockKey(opts.key ?? inUse.privatePem, PASS);
    },
    print: (line) => printed.push(line),
    ...opts.deps,
  };
  return { deps, manifest, files, printed, asked: () => asked };
}

describe("signing a release", () => {
  it("makes a signature a client's page accepts, and says plainly what was signed", async () => {
    const { deps, manifest, files, printed } = await setup({ change: { urgent: true } });
    const signature = await signRelease(deps);
    expect(await verifyRelease({ manifest, files, signature }, trustedKeys, 6)).toMatchObject({ ok: true, signedWith: "inUse" });
    const said = printed.join("\n");
    for (const part of ["Release 7 - URGENT", "abc1234", "Nothing looks different.", "Leave balances load faster.", "0001_init.sql", "no control panel page", "with the key in use"]) {
      expect(said).toContain(part);
    }
  });

  it("works with the spare key, and says that's the one used", async () => {
    const { deps, printed } = await setup({ key: spare.privatePem });
    await signRelease(deps);
    expect(printed.at(-1)).toContain("with the spare key");
  });

  it("refuses a key that clients don't trust", async () => {
    const { deps } = await setup({ key: makeKey(PASS).privatePem });
    await expect(signRelease(deps)).rejects.toThrow(/isn't one of the two/);
  });

  it.each<[string, Parameters<typeof setup>[0], RegExp]>([
    ["its commit isn't on main", { deps: { onMain: () => false } }, /isn't on main/],
    ["its number is already out", { deps: { latestReleased: 7 } }, /already out/],
    ["a file isn't what its commit builds", { deps: { rebuild: async () => ({ ...(await (await setup()).deps.rebuild("")), files: { "sync.js": bytes("other") } }) } }, /isn't what its commit builds/],
    ["its details aren't what its commit builds", { deps: { rebuild: async () => ({ ...(await (await setup()).deps.rebuild("")), manifest: bytes("{}") }) } }, /isn't what its commit builds/],
    ["it has no spare key", { trusted: { inUse: inUse.publicKey, spare: null } }, /two different keys/],
    ["its spare is the same key", { trusted: { inUse: inUse.publicKey, spare: inUse.publicKey } }, /two different keys/],
  ])("stops before asking for the passphrase when %s", async (_what, opts, message) => {
    const { deps, asked } = await setup(opts);
    await expect(signRelease(deps)).rejects.toThrow(message);
    expect(asked()).toBe(false);
  });

  it("keeps the key file useless without its passphrase", () => {
    expect(inUse.privatePem).toContain("ENCRYPTED PRIVATE KEY");
    expect(() => unlockKey(inUse.privatePem, "wrong")).toThrow(/doesn't open/);
  });
});
