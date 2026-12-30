/**
 * A Linked employee's Baseline (ADR-0009): one keyed fingerprint per **unit**
 * of their mapped pack, never a value (ADR-0001).
 *
 * A unit is a single field, or a group EH needs sent whole (#135): bank
 * account 1, residential address, emergency contact 1, super, tax declaration,
 * the pay-run set. Constants (`rules.constants`) and the Payroll ID itself are
 * left out: they aren't the employee's data, and a Linked employee is never
 * sent a constant.
 *
 * Fingerprints are HMAC-SHA-256 under `BASELINE_KEY`, so a stored fingerprint
 * of a 9-digit TFN can't be brute-forced. The key id is an HMAC of a fixed
 * label under the same key: it tells two keys apart without revealing either.
 */
import { canonicalJson } from "./canonical.js";
import type { Baseline } from "./gateway.js";
import type { EhSuperFund } from "../eh/types.js";
import { INTERNATIONAL_STATE, REQUIRED_BLANK, type MappingResult } from "../mapping/apply.js";
import type { FieldMap } from "../mapping/schema.js";

/**
 * The names of the units that group several EH fields. Any other unit is a
 * single field, named after it. Use these, not bare strings, so a misspelt
 * unit fails to compile.
 */
export const UNIT = {
  payRun: "payRun",
  taxDeclaration: "taxDeclaration",
  bankAccount1: "bankAccount1",
  residentialAddress: "residentialAddress",
  emergencyContact1: "emergencyContact1",
  super: "super",
} as const;

/** A unit that groups several EH fields: one of {@link UNIT}. */
export type GroupUnit = (typeof UNIT)[keyof typeof UNIT];

const PAY_RUN_KEY_LIST = [
  "paySchedule",
  "primaryLocation",
  "primaryPayCategory",
  "rate",
  "rateUnit",
  "payRateTemplate",
  "hoursPerWeek",
  "hoursPerDay",
  "awardId",
] as const;

/** An EH field in the pay-run unit. */
export type PayRunKey = (typeof PAY_RUN_KEY_LIST)[number];

/** Every pay-run key the mapping can emit (as `PAY_RUN_ALL` in mapping/apply.ts). */
const PAY_RUN_KEYS: ReadonlySet<string> = new Set(PAY_RUN_KEY_LIST);

/**
 * What the pay-run unit's fingerprint covers: the Connecteam pay rate only.
 * The rest of the set comes from the field map, so a client changing a
 * default doesn't send every Linked employee's set again (ADR-0009).
 */
const PAY_RATE_KEYS: ReadonlySet<string> = new Set<PayRunKey>(["rate", "rateUnit"]);

const TAX_DECLARATION_KEYS: ReadonlySet<string> = new Set([
  "claimTaxFreeThreshold",
  "australianResident",
  "helpDebt",
  "stslDebt",
]);

/** Groups matched by EH field-name prefix. `bankAccount1` itself (the payment method) is in the bank group. */
const PREFIX_GROUPS: ReadonlyArray<readonly [prefix: string, unit: GroupUnit]> = [
  ["bankAccount1", UNIT.bankAccount1],
  ["residential", UNIT.residentialAddress],
  ["emergencyContact1_", UNIT.emergencyContact1],
  ["superFund1_", UNIT.super],
];

/** The unit an EH field belongs to: its group's name, or the field's own name. */
export function unitOf(ehField: string): string {
  if (PAY_RUN_KEYS.has(ehField)) return UNIT.payRun;
  if (TAX_DECLARATION_KEYS.has(ehField)) return UNIT.taxDeclaration;
  for (const [prefix, unit] of PREFIX_GROUPS) if (ehField.startsWith(prefix)) return unit;
  return ehField;
}

/** What a Baseline needs of the field map. Only the constants are needed to split a payload. */
type BaselineMap = Pick<FieldMap, "rules"> & Partial<Pick<FieldMap, "fields" | "employmentHero">>;

/** The EH fields the field map sets as constants: never part of a unit. */
function constantsOf(map: Pick<FieldMap, "rules">): ReadonlySet<string> {
  return new Set(Object.keys(map.rules?.constants ?? {}));
}

/** Stands in for a field the pack holds but couldn't map. No real value is an object, so it never equals one. */
const UNMAPPED = { unmapped: true } as const;

/**
 * The mapped payload split into units, without the Payroll ID or any constant.
 * `unmapped` names EH fields with a mapping issue: they're in the unit as
 * {@link UNMAPPED}, so once fixed the unit reads as changed and is sent, not
 * as a new unit baselined without sending (ADR-0009).
 */
export function unitsOf(
  payload: Record<string, unknown>,
  map: Pick<FieldMap, "rules">,
  unmapped: readonly string[] = [],
): Record<string, Record<string, unknown>> {
  const constants = constantsOf(map);
  const units: Record<string, Record<string, unknown>> = {};
  const entries: Array<[string, unknown]> = [...Object.entries(payload), ...unmapped.map((f) => [f, UNMAPPED] as [string, unknown])];
  for (const [key, value] of entries) {
    if (key === "externalId" || constants.has(key)) continue;
    (units[unitOf(key)] ??= {})[key] = value;
  }
  return units;
}

/**
 * Every unit the field map can fill, blank or not: its `fields` rules, the
 * units its `rules` build (#266), and the pay-run set when the map builds one. A unit missing from a Baseline's
 * `filled` that's in here now was added to the map after it (#152).
 */
function unitsInMap(map: BaselineMap): string[] {
  const constants = constantsOf(map);
  const units = new Set((map.fields ?? []).filter((f) => !constants.has(f.eh)).map((f) => unitOf(f.eh)));
  if (map.rules?.super) units.add(UNIT.super);
  if (map.rules?.taxDeclaration) units.add(UNIT.taxDeclaration);
  const eh = map.employmentHero;
  if (eh?.defaults || eh?.perEmployeeRate) units.add(UNIT.payRun);
  return [...units];
}

function hmacKey(secret: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
}

type HmacKey = Awaited<ReturnType<typeof hmacKey>>;

async function hmacHex(key: HmacKey, input: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The id stored beside a Baseline's fingerprints, so a changed `BASELINE_KEY` is noticed (ADR-0009). */
export async function baselineKeyId(secret: string): Promise<string> {
  return (await hmacHex(await hmacKey(secret), "eh-payroll-sync baseline key id")).slice(0, 16);
}

/**
 * The Baseline of a mapped payload: one fingerprint per unit. The unit name is
 * part of what's signed, so two units holding the same values still differ.
 * The pay-run unit signs only {@link PAY_RATE_KEYS}. `smsfAbn` is the mapping's
 * own ({@link MappingResult.smsfAbn}): kept beside the units, as a fingerprint.
 */
export async function takeBaseline(
  payload: Record<string, unknown>,
  map: BaselineMap,
  secret: string,
  unmapped: readonly string[] = [],
  smsfAbn?: MappingResult["smsfAbn"],
): Promise<Baseline> {
  if (!secret) throw new Error("BASELINE_KEY is not set");
  const key = await hmacKey(secret);
  const units: Record<string, string> = {};
  const filled: Record<string, string[]> = {};
  for (const [unit, values] of Object.entries(unitsOf(payload, map, unmapped))) {
    const signed =
      unit === UNIT.payRun ? Object.fromEntries(Object.entries(values).filter(([k]) => PAY_RATE_KEYS.has(k))) : values;
    units[unit] = await hmacHex(key, canonicalJson({ unit, values: signed }));
    filled[unit] = Object.keys(values).sort();
  }
  // A blank unit has no fingerprint, but is known: once filled in, it's a change to send.
  for (const unit of unitsInMap(map)) filled[unit] ??= [];
  const smsfFingerprint = smsfAbn == null ? smsfAbn : await hmacHex(key, canonicalJson({ smsfAbn }));
  return { keyId: await baselineKeyId(secret), units, filled, rulesKnown: true, ...(smsfFingerprint !== undefined ? { smsfFingerprint } : {}) };
}

/**
 * The units in `now` that `before` didn't know of: added to the field map
 * after it was taken (#152). A Baseline with no `filled` record knows only
 * the units it has a fingerprint for.
 */
export function newUnits(before: Baseline, now: Baseline): string[] {
  const known = new Set(Object.keys(before.filled ?? before.units));
  return Object.keys(now.filled ?? now.units).filter((unit) => !known.has(unit));
}

/**
 * Whether super is filled in `now` but `before` can't say if that's a change
 * (#266): a Baseline taken before its `rules` units were listed has no
 * `super` entry both when super was blank and when the map had no super rule
 * yet. One with no `filled` record at all is left to {@link newUnits}.
 */
export function superUndecided(before: Baseline, now: Baseline): boolean {
  if (before.rulesKnown || !before.filled || UNIT.super in before.filled) return false;
  return (now.filled?.[UNIT.super] ?? []).length > 0;
}

/** `before` with super recorded as blank when it was taken, so super filled in since is a change to send. */
export function withSuperBlank(before: Baseline): Baseline {
  return { ...before, filled: { ...before.filled, [UNIT.super]: [] } };
}

/**
 * Whether an EH super fund is the one in the mapped `payload`: the same USI
 * and member number, spacing and case aside. A fund's name is typed freely,
 * so it isn't compared. One missing either (a partly filled one) is never the same.
 */
export function isSameFund(payload: Record<string, unknown>, fund: EhSuperFund): boolean {
  const plain = (v: unknown) => String(v ?? "").replace(/[\s-]/g, "").toLowerCase();
  const same = (ours: unknown, theirs: unknown) => plain(ours) !== "" && plain(ours) === plain(theirs);
  return same(payload.superFund1_ProductCode, fund.superProduct?.productCode) && same(payload.superFund1_MemberNumber, fund.memberNumber);
}

/**
 * The EH fields that held a value in `before` and are blank in `now`, by
 * unit: a cleared field, or a group now partly blank (#152). Empty for a
 * Baseline with no `filled` record. The pay-run set isn't the employee's to
 * clear: its keys come and go with the rate and the field map's defaults.
 */
export function clearedFields(before: Baseline, now: Baseline): Record<string, string[]> {
  const cleared: Record<string, string[]> = {};
  for (const [unit, fields] of Object.entries(before.filled ?? {})) {
    if (unit === UNIT.payRun) continue;
    const still = new Set(now.filled?.[unit] ?? []);
    const gone = fields.filter((f) => !still.has(f));
    if (gone.length > 0) cleared[unit] = gone;
  }
  return cleared;
}

/**
 * The groups held until they're whole, and the fields each needs. The payment
 * method and percentage aren't the employee's, and EH takes a missing country
 * as Australia.
 */
const HELD_UNTIL_WHOLE: ReadonlyArray<{ unit: GroupUnit; fields: ReadonlySet<string> }> = [
  { unit: UNIT.bankAccount1, fields: new Set(["bankAccount1_AccountName", "bankAccount1_BSB", "bankAccount1_AccountNumber"]) },
  { unit: UNIT.residentialAddress, fields: new Set(["residentialStreetAddress", "residentialSuburb", "residentialState", "residentialPostCode"]) },
];

/**
 * The units a Linked employee's sync holds back for now: bank account 1 (#258)
 * and the residential address, while any of their fields the map has is blank,
 * so one filled in one save at a time reaches EH once, whole. Given a suburb
 * alone, EH picks a state and postcode itself, and can pick the wrong place.
 * Its Baseline mustn't move meanwhile. A field holding something the sync
 * can't use isn't blank: that's a Correction once the rest is filled in. An
 * overseas address isn't held: the admin is told to enter it by hand.
 */
export function heldUnits(mapped: Pick<MappingResult, "payload" | "issues">, map: Pick<FieldMap, "fields" | "rules">): GroupUnit[] {
  const constants = constantsOf(map);
  const unusable = new Set(mapped.issues.filter((i) => i.reason !== REQUIRED_BLANK).map((i) => i.ehField));
  const blank = ({ eh }: { eh: string }) => !constants.has(eh) && !(eh in mapped.payload) && !unusable.has(eh);
  return HELD_UNTIL_WHOLE.filter(
    ({ unit, fields }) =>
      !(unit === UNIT.residentialAddress && mapped.payload.residentialState === INTERNATIONAL_STATE) &&
      map.fields.some((f) => fields.has(f.eh) && blank(f)),
  ).map(({ unit }) => unit);
}

/** The units whose fingerprint differs between two Baselines: what changed since `before` was taken. */
export function changedUnits(before: Baseline, now: Baseline): string[] {
  return Object.keys(now.units).filter((unit) => now.units[unit] !== before.units[unit]);
}

/**
 * The Baseline taken when the admin confirms a pair in the link stage (#230):
 * stored with the pending link, so every change after it reaches EH at the
 * link. A unit marked **Use Connecteam's** is recorded as blank then (known,
 * no fingerprint), so the link sends it. The pay-run set is left out: the
 * stage doesn't read pay rates, so at the link it's baselined without being
 * sent, as before.
 */
export async function baselineAtConfirm(
  payload: Record<string, unknown>,
  map: BaselineMap,
  secret: string,
  opts: { useConnecteam?: readonly string[]; unmapped?: readonly string[]; smsfAbn?: MappingResult["smsfAbn"] | undefined } = {},
): Promise<Baseline> {
  const b = await takeBaseline(payload, map, secret, opts.unmapped, opts.smsfAbn);
  const units = { ...b.units };
  const filled = { ...b.filled };
  delete units[UNIT.payRun];
  delete filled[UNIT.payRun];
  for (const unit of opts.useConnecteam ?? []) {
    delete units[unit];
    filled[unit] = [];
  }
  return { ...b, units, filled };
}
