/** What the control panel checks before it installs a release, in the runtime it will check it in (#306, ADR-0020). */
import { beforeAll, describe, expect, it } from "vitest";
import { signedMessage, verifyRelease, type DeliveredRelease, type TrustedKeys } from "../../src/release/verify.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const base64 = (raw: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(raw)));
// printf 'sync code' | sha256sum, and the same for 'page code'.
const SYNC_SHA = "b22d09e3dab0a428740230cfa236ca65b97ad11dad9de33f9e7a11e55f83793c";
const PAGE_SHA = "52df0bac79fa46849ea86cb4ec6eba0bb3e7a5c0b694a9fe366daceeab049bc7";

let inUse: CryptoKeyPair, spare: CryptoKeyPair, stranger: CryptoKeyPair, trusted: TrustedKeys;
const newKey = async () => (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const publicKey = async (pair: CryptoKeyPair) => base64((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);

beforeAll(async () => {
  [inUse, spare, stranger] = await Promise.all([newKey(), newKey(), newKey()]);
  trusted = { inUse: await publicKey(inUse), spare: await publicKey(spare) };
});

const manifest = {
  format: 1, product: "eh-payroll-sync", number: 7, commit: "a".repeat(40), urgent: false,
  notice: "Nothing looks different.", notes: "",
  files: {
    "sync.js": { sha256: SYNC_SHA, compatibilityDate: "2026-08-15", compatibilityFlags: ["nodejs_compat"] },
    "page.js": { sha256: PAGE_SHA, compatibilityDate: "2026-08-15", compatibilityFlags: [] },
  },
  migrations: [{ name: "0001_init.sql", sql: "CREATE TABLE a (id INTEGER);" }],
};

async function release(opts: { signer?: CryptoKeyPair; change?: Record<string, unknown> } = {}): Promise<DeliveredRelease> {
  const signed = bytes(JSON.stringify({ ...manifest, ...opts.change }));
  const signature = base64(await crypto.subtle.sign("Ed25519", (opts.signer ?? inUse).privateKey, signedMessage(signed)));
  return { manifest: signed, signature, files: { "sync.js": bytes("sync code"), "page.js": bytes("page code") } };
}

const refusal = async (delivered: DeliveredRelease, running: number | null = 6) => {
  const result = await verifyRelease(delivered, trusted, running);
  return result.ok ? "accepted" : result.reason;
};

describe("a release", () => {
  it("is accepted when the integrator signed it", async () => {
    expect(await verifyRelease(await release(), trusted, 6)).toMatchObject({ ok: true, signedWith: "inUse", release: { number: 7, notice: "Nothing looks different." } });
  });

  it("is accepted when it was signed with the spare key", async () => {
    expect(await verifyRelease(await release({ signer: spare }), trusted, 6)).toMatchObject({ ok: true, signedWith: "spare" });
  });

  it("is refused when it was signed with any other key, even while no key is trusted yet", async () => {
    expect(await refusal(await release({ signer: stranger }))).toBe("bad-signature");
    expect(await verifyRelease(await release(), { inUse: null, spare: null }, null)).toMatchObject({ ok: false, reason: "bad-signature" });
  });

  it.each([["missing", null], ["blank", " \n"]])("is refused when its signature is %s", async (_what, signature) => {
    expect(await refusal({ ...(await release()), signature })).toBe("no-signature");
  });

  it.each(["not base64!", "AAAA"])("is refused, without an error, when its signature is %j", async (signature) => {
    expect(await refusal({ ...(await release()), signature })).toBe("bad-signature");
  });

  it.each(["sync.js", "page.js"] as const)("is refused when %s was changed or is missing", async (name) => {
    const good = await release();
    expect(await refusal({ ...good, files: { ...good.files, [name]: bytes("other code") } })).toBe("changed-file");
    const { [name]: _gone, ...rest } = good.files;
    expect(await refusal({ ...good, files: rest })).toBe("changed-file");
  });

  it("is refused when it comes with a file the signature doesn't cover", async () => {
    const { "page.js": _page, ...syncOnly } = manifest.files;
    expect(await refusal(await release({ change: { files: syncOnly } }))).toBe("changed-file");
  });

  it("is refused when its details, such as a database change, were altered after signing", async () => {
    const good = await release();
    const altered = bytes(new TextDecoder().decode(good.manifest).replace("CREATE TABLE a", "DROP TABLE a"));
    expect(await refusal({ ...good, manifest: altered })).toBe("bad-signature");
  });

  it("is refused when its number is lower than the one running", async () => {
    expect(await refusal(await release(), 8)).toBe("older");
  });

  it("is accepted again at the number already running, so pressing Update twice does no harm", async () => {
    expect(await refusal(await release(), 7)).toBe("accepted");
  });

  it("is refused when it's signed but in a form this page can't read", async () => {
    expect(await refusal(await release({ change: { format: 2 } }))).toBe("unreadable");
    expect(await refusal(await release({ change: { product: "something-else" } }))).toBe("unreadable");
    expect(await refusal(await release({ change: { number: "7" } }))).toBe("unreadable");
  });
});
