/**
 * Pure value transforms: Connecteam field value -> Employment Hero-ready value.
 * Also {@link readPhoneAu}, the reading {@link phoneAu} is built on, exported
 * so the link stage's compare reads a number exactly as it's sent.
 *
 * Every function is total and side-effect free. On input it cannot make sense of
 * it throws {@link TransformError} with a human-readable reason and no field
 * context - the caller ({@link ./apply}) attaches which fields were involved.
 */

export class TransformError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "TransformError";
  }
}

function asString(v: unknown): string {
  if (typeof v === "string") return v;
  throw new TransformError(`expected a string, got ${v === null ? "null" : typeof v}`);
}

export function trimString(v: unknown): string {
  const s = asString(v).trim();
  if (s === "") throw new TransformError("value is blank");
  return s;
}

export function lowerTrim(v: unknown): string {
  return trimString(v).toLowerCase();
}

const DMY = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

export function dateDmyToIso(v: unknown): string {
  const m = DMY.exec(asString(v).trim());
  if (!m) throw new TransformError(`expected a date as DD/MM/YYYY, got "${String(v)}"`);
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new TransformError(`"${String(v)}" is not a real calendar date`);
  }
  const iso = d.toISOString().slice(0, 10);
  return iso;
}

const DIGITS_ONLY = /^\d+$/;

export function digits(v: unknown): string {
  // Tolerates `number` input on purpose: Connecteam historically stored TFN / BSB
  // / postcode as numeric fields, and a stray numeric value can still arrive.
  const source =
    typeof v === "number" && Number.isFinite(v) ? String(v) : asString(v);
  const raw = source.replace(/[\s-]/g, "");
  if (raw === "" || !DIGITS_ONLY.test(raw)) {
    throw new TransformError(`expected digits (spaces and hyphens allowed), got "${String(v)}"`);
  }
  return raw;
}

export function zeroPad(v: unknown, length: number): string {
  const d = digits(v);
  if (d.length > length) {
    throw new TransformError(`"${d}" is longer than the expected ${length} digits`);
  }
  return d.padStart(length, "0");
}

/**
 * A plain non-negative number (e.g. Employment Hero `hoursPerWeek`). Accepts a
 * numeric Connecteam value or a numeric string; rejects anything non-finite or
 * negative. Returns a `number`, not a string - EH's unstructured endpoint takes
 * `hoursPerWeek` / `rate` as JSON numbers (`docs/eh-pay-defaults.md`).
 */
export function decimalNumber(v: unknown): number {
  let n: number;
  if (typeof v === "number") {
    n = v;
  } else {
    const s = String(v).trim();
    // `Number("")` is 0 - treat a blank value as "not a number", not zero.
    if (s === "") throw new TransformError("expected a number, got a blank value");
    n = Number(s);
  }
  if (!Number.isFinite(n)) {
    throw new TransformError(`expected a number, got "${String(v)}"`);
  }
  if (n < 0) {
    throw new TransformError(`expected a non-negative number, got ${n}`);
  }
  return n;
}

interface DropdownOption {
  id: number;
  value: string;
}

function isDropdownOption(x: unknown): x is DropdownOption {
  return typeof x === "object" && x !== null && typeof (x as DropdownOption).value === "string";
}

export function dropdownValue(v: unknown): string {
  if (typeof v === "string") return trimString(v);
  if (!Array.isArray(v) || v.length === 0) {
    throw new TransformError("expected a non-empty Connecteam dropdown value");
  }
  if (v.length > 1) {
    throw new TransformError("expected a single-select dropdown but got multiple values");
  }
  const [only] = v;
  if (!isDropdownOption(only)) {
    throw new TransformError("dropdown option has no string `value`");
  }
  return only.value.trim();
}

interface LocationValue {
  address?: unknown;
}

export function locationField(v: unknown, part: "full" | "streetLine"): string {
  if (typeof v !== "object" || v === null || typeof (v as LocationValue).address !== "string") {
    throw new TransformError("expected a Connecteam location value with an `address` string");
  }
  const address = ((v as { address: string }).address).trim();
  if (address === "") throw new TransformError("location `address` is blank");
  if (part === "full") return address;
  return streetLineOf(address);
}

/**
 * A comma-separated part that ends in an Australian state or territory and a
 * postcode ("Sampleville VIC 3000", "VIC 3000", "Sampleville Victoria 3000"):
 * where the locality starts, so the street line ends before it.
 */
const STATES =
  "NSW|VIC|QLD|SA|WA|TAS|NT|ACT|New South Wales|Victoria|Queensland|South Australia|Western Australia|Tasmania|Northern Territory|Australian Capital Territory";
const STATE_AND_POSTCODE = new RegExp(`\\b(?:${STATES})\\s+\\d{4}$`, "i");

/** A part holding only a state or territory and a postcode ("VIC 3000"), with the suburb in the part before it. */
const STATE_AND_POSTCODE_ONLY = new RegExp(`^${STATE_AND_POSTCODE.source}`, "i");

/** A part holding only a state or territory ("VIC"). */
const STATE_ONLY = new RegExp(`^(?:${STATES})$`, "i");

/** A part holding only a postcode ("3000"). */
const POSTCODE_ONLY = /^\d{4}$/;

/**
 * A locality written in a way {@link STATE_AND_POSTCODE} doesn't read (#247):
 * no state ("Sampleville 3000"), or postcode first ("Sampleville 3000 VIC",
 * "3000 VIC"). Tested on {@link localityText}.
 */
const LOCALITY_WRITTEN_OTHERWISE = new RegExp(
  `^(?:[^\\d]*[a-z][^\\d]*\\s+\\d{4}|(?:[^\\d]*\\s+)?\\d{4}\\s+(?:${STATES}))$`,
  "i",
);

/** A locality part holding no suburb: only a state, a postcode, or both, in either order. */
const LOCALITY_WITHOUT_SUBURB = new RegExp(`^(?:(?:${STATES})(?:\\s+\\d{4})?|\\d{4}(?:\\s+(?:${STATES}))?)$`, "i");

/** A part as {@link LOCALITY_WRITTEN_OTHERWISE} reads it: no dots ("Vic.", "N.S.W."), and no "Australia" after it. */
function localityText(part: string): string {
  return part.replace(/\./g, "").replace(/\s+Australia$/i, "").trim();
}

/**
 * A street number followed by a name: "100 Sample Street", "3/100 Sample
 * Street", "100-102 Sample Street", "1A Sample Street". Not a floor ordinal
 * ("2nd Floor") or a number on its own ("3", "12A").
 */
const STREET_NUMBER_AND_NAME = /^\d+[a-z]?(?:[/-]\d+[a-z]?)*\s+\S/i;

/** A part ending in a street type, with or without a number: "Sample Road", "Lot 5 Sample Road". */
const STREET_TYPES =
  "Street|St|Road|Rd|Avenue|Ave|Av|Lane|Ln|Drive|Dr|Highway|Hwy|Court|Ct|Place|Pl|Crescent|Cres|Way|Parade|Pde|Boulevard|Blvd|Bvd|Close|Cl|Terrace|Tce|Circuit|Cct|Grove|Gr|Square|Sq|Esplanade|Esp|Track|Trail|Rise|Row|Mews|Walk|Promenade|Loop|Alley|Arcade|Freeway|Fwy|Parkway|Pkwy";
const ENDS_IN_STREET_TYPE = new RegExp(`\\b(?:${STREET_TYPES})\\.?(?:\\s+(?:North|South|East|West|N|S|E|W))?$`, "i");

/**
 * A comma-separated part that holds a street as #234 recognised one: a
 * numbered street, or one ending in a street type. Left as #234 wrote it, so
 * every address #234 maps keeps its street line; #247's wider forms are
 * {@link isStreetPartInAnyForm}.
 */
function isStreetPart(part: string): boolean {
  return STREET_NUMBER_AND_NAME.test(part) || ENDS_IN_STREET_TYPE.test(part);
}

/** Street types that name shopping centres as often as streets. */
const CENTRE_STREET_TYPES = "Plaza|Mall|Concourse";

/** Road types that take a route number ("Highway 1", "M1 Motorway"): #234's, plus the extra Motorway. */
const ROUTE_STREET_TYPES = "Highway|Hwy|Freeway|Fwy|Motorway";

/** Street types #234's list didn't have (#247), with the route types it didn't have (Motorway). */
const EXTRA_STREET_TYPES = [
  "Quay|Wharf|Broadway|Glen|Vista|Heights|Ridge|Point|Bend|Chase|Corso|Boardwalk|Strand",
  CENTRE_STREET_TYPES,
  ...ROUTE_STREET_TYPES.split("|").filter((type) => !STREET_TYPES.split("|").includes(type)),
].join("|");

/** #234 street types that also name a block of units or offices: "Sample Court", "Sample Place". */
const BUILDING_STREET_TYPES = "Court|Ct|Place|Pl|Mews|Square|Sq|Terrace|Tce|Arcade";

/** A house number: "100", "1A", "3/100", "100-102", "100A-B". */
const HOUSE_NUMBER = "\\d+[a-z]?(?:[/-](?:\\d+[a-z]?|[a-z]))*";

/**
 * A direction after the street type. "Est" isn't one: in an Australian
 * address it more often means Estate ("Sample Rise Est").
 */
const DIRECTION = "(?:\\s+(?:North|South|East|West|Nth|Sth|Wst|N|S|E|W))?";

/** A part ending in any street type, with any direction: "Sample Mall", "Sample Way Nth". */
const ENDS_IN_ANY_STREET_TYPE = new RegExp(`\\b(?:${STREET_TYPES}|${EXTRA_STREET_TYPES})\\.?${DIRECTION}$`, "i");

/** A part ending in one of {@link CENTRE_STREET_TYPES}. */
const ENDS_IN_CENTRE_STREET_TYPE = new RegExp(`\\b(?:${CENTRE_STREET_TYPES})$`, "i");

/**
 * A street type followed by more of the street: a bracket ("Sample Rd (Lot
 * 7)"), a corner ("Cnr Sample Rd & Highway 31") or a house number written
 * after the name ("Sample Street 12").
 */
const STREET_TYPE_THEN_MORE = new RegExp(
  `\\b(?:${STREET_TYPES}|${EXTRA_STREET_TYPES})\\.?\\s*(?:\\(|&|${HOUSE_NUMBER}$)`,
  "i",
);

/** A numbered route: "Highway 1", "State Route 20", "Freeway A2", "M1 Motorway". */
const NUMBERED_ROUTE = new RegExp(
  [
    `^(?:(?:State|National|Tourist|Metro)\\s+)?(?:Route|${ROUTE_STREET_TYPES})\\s+[a-z]?\\d{1,3}[a-z]?$`,
    `^[a-z]\\d{1,3}\\s+(?:${ROUTE_STREET_TYPES})$`,
  ].join("|"),
  "i",
);

/**
 * A street number followed by a name, in any of the forms
 * {@link STREET_NUMBER_AND_NAME} reads, plus "No. 12 …", "#12 …" and
 * "100A-B …".
 */
const ANY_STREET_NUMBER_AND_NAME = new RegExp(`^(?:No\\.?\\s*|#\\s*)?${HOUSE_NUMBER}\\s+\\S`, "i");

/**
 * A part that holds a street in any form #247 reads, including those #234
 * didn't: an extra street type or direction, a street type with more after
 * it, a numbered route, or another number form.
 */
function isStreetPartInAnyForm(part: string): boolean {
  return (
    ENDS_IN_ANY_STREET_TYPE.test(part) ||
    STREET_TYPE_THEN_MORE.test(part) ||
    NUMBERED_ROUTE.test(part) ||
    ANY_STREET_NUMBER_AND_NAME.test(part)
  );
}

/**
 * A certain street, not a building or estate: a street type with a number
 * ("100 Sample Street", "Lot 5 Sample Road", "12 Sample Mall"), a corner
 * ("Cnr Sample St & Other Rd") or a numbered route ("Highway 1"). "Sample
 * Court" could name a building, and "2 Sample Estate" an estate.
 */
function isCertainStreetPart(part: string): boolean {
  return NUMBERED_ROUTE.test(part) || (ENDS_IN_ANY_STREET_TYPE.test(part) && /\d|&/.test(part));
}

/**
 * A part ending in one of {@link BUILDING_STREET_TYPES}, read the way
 * {@link ENDS_IN_ANY_STREET_TYPE} reads an ending: "Sample Court", "Sample Ct.".
 */
const ENDS_IN_BUILDING_STREET_TYPE = new RegExp(`\\b(?:${BUILDING_STREET_TYPES})\\.?${DIRECTION}$`, "i");

/**
 * A street part that may name a building or estate rather than the street:
 * no street type at all ("2 Sample Estate"), or one that also names a block
 * ("Sample Court"). A certain street after it is the real one.
 */
function mayNameBuildingOrEstate(part: string): boolean {
  return !isCertainStreetPart(part) && (!ENDS_IN_ANY_STREET_TYPE.test(part) || ENDS_IN_BUILDING_STREET_TYPE.test(part));
}

/**
 * A postal box: "PO Box 12", "P.O. Box 12", "GPO Box 12", "Locked Bag 5",
 * "CMB 12". Not a rural mail box (RMB, RSD), which is a residential address.
 */
const POSTAL_BOX = /^(?:(?:G\.?\s*)?P\.?\s*O\.?\s*Box|Post\s+Office\s+Box|Locked\s+Bag|Private\s+Bag|CMB|CMA)\b/i;

/** A building named first: "Sample Shopping Centre", "Sample Tower", "Sample House". */
const BUILDING_NAME = /\b(?:Centre|Center|Tower|Towers|House|Building|Complex|Chambers|Apartments|Residences)$/i;

/** A floor named without a number: "Ground Floor", "Lower Ground", "Basement", "Mezzanine Level". */
const FLOOR_NAME = /^(?:(?:lower|upper)\s+)?(?:ground|basement|mezzanine|lobby|penthouse)(?:\s+(?:floor|level))?$/i;

/** Words for a unit, level, lot or rural mail box written before the street: "Unit", "Shop", "Lot", "RMB". */
const UNIT_WORDS = [
  "Unit|U|Apartment|Apt|Flat|Level|Lvl|L|Suite|Ste",
  "Units|Shops|Shop|Lot|Factory|Warehouse|Office|Villa|Townhouse|RMB|RSD",
].join("|");

/** A unit's number, or two of them: "3", "4B", "G12", "T-12", "1.02", "#3", "3/4", "1-3", "101 - 102". */
const UNIT_NUMBER = "#?\\s*[a-z]?-?\\d+(?:\\.\\d+)?[a-z]?(?:\\s*[/-]\\s*[a-z]?\\d+[a-z]?)?";

/**
 * A first part that is plainly a unit or level, and nothing else: a unit
 * word and its number ("Unit 3", "Shop G12", "Suite 1.02", "Lot 7", "RMB
 * 1234"), a bare number ("3", "12A"), a numbered floor ("1st Floor"), a named
 * floor ("Ground Floor"), or a single letter ("G"). Anything more ("Lot 5
 * Sample Cr", "Unit 4 Sample Heights", "Highway 1") might be the street
 * itself, or a unit in a named complex, and the text can't tell which.
 */
const PLAIN_UNIT = new RegExp(
  [
    `(?:${UNIT_WORDS})\\.?\\s*${UNIT_NUMBER}`,
    "\\d+[a-z]?",
    "\\d+(?:st|nd|rd|th)\\s+(?:Floor|Level)",
    FLOOR_NAME.source.slice(1, -1), // FLOOR_NAME without its ^ and $
    "[a-z]",
  ]
    .map((form) => `^(?:${form})$`)
    .join("|"),
  "i",
);

/**
 * #234's test for a first part to run on past: it holds a number, is a named
 * floor, or is a single letter. #247 changes the street line only for the
 * {@link PLAIN_UNIT} and {@link POSTAL_BOX} ones; the rest ("Lot 5 Sample
 * Cr", "Highway 1") might be the street itself and keep #234's value. A first part with no number could
 * be an unnumbered street the street-type list doesn't know ("Broadway", "The
 * Strand"), so #234 doesn't run on past it.
 */
function isUnitOrLevelAsIn234(part: string): boolean {
  return /\d/.test(part) || FLOOR_NAME.test(part) || /^[a-z]$/i.test(part);
}

/**
 * Where #234 stops the search for the street: at the first part ending in a
 * state and postcode, or at the suburb before it when that part holds only
 * the state and postcode and the part before it isn't a numbered street. -1
 * when no part ends in a state and postcode.
 */
function streetSearchEndAsIn234(parts: string[]): number {
  const localityIndex = parts.findIndex((part, i) => i > 0 && STATE_AND_POSTCODE.test(part));
  if (localityIndex === -1) return -1;
  const suburbOnItsOwn =
    STATE_AND_POSTCODE_ONLY.test(parts[localityIndex]!) && !STREET_NUMBER_AND_NAME.test(parts[localityIndex - 1]!);
  return suburbOnItsOwn ? localityIndex - 1 : localityIndex;
}

/**
 * The street line exactly as #234 maps a first part that it reads as a unit or level:
 * on to the first #234 street part before #234's locality, or the first part
 * alone.
 */
function streetLineAsIn234(parts: string[]): string {
  const searchEnd = streetSearchEndAsIn234(parts);
  const streetIndex = parts.findIndex((part, i) => i > 0 && i < searchEnd && isStreetPart(part));
  return streetIndex === -1 ? parts[0]! : parts.slice(0, streetIndex + 1).join(", ");
}

/**
 * Where the search for the street stops: at the locality part, or at the
 * suburb before it when the locality part holds no suburb ("VIC 3000"), as
 * long as that part isn't a numbered street. -1 when there's no locality.
 */
function streetSearchEnd(parts: string[]): number {
  const end = streetSearchEndAsIn234(parts);
  if (end !== -1) return end;
  const text = parts.map(localityText);
  let start = text.findIndex((part, i) => i > 0 && (POSTCODE_ONLY.test(part) || LOCALITY_WRITTEN_OTHERWISE.test(part)));
  if (start === -1) return -1;
  // "…, Sampleville, VIC, 3000": the state in its own part before the postcode
  if (POSTCODE_ONLY.test(text[start]!) && start > 1 && STATE_ONLY.test(text[start - 1]!)) start -= 1;
  const suburbOnItsOwn =
    LOCALITY_WITHOUT_SUBURB.test(text[start]!) && !ANY_STREET_NUMBER_AND_NAME.test(parts[start - 1]!);
  return suburbOnItsOwn ? start - 1 : start;
}

/**
 * The index of the street part between the first part and `searchEnd`, or
 * -1. It's the part #234 finds, unless that part may name a building or
 * estate ("Sample Court", "2 Sample Estate") and a certain street comes
 * later. When #234 finds none, it's a certain street; then, with
 * `anyForm`, a street in any form, a shopping-centre type (Plaza, Mall) last.
 */
function findStreetIndex(parts: string[], searchEnd: number, anyForm: boolean): number {
  const find = (after: number, test: (part: string) => boolean) =>
    parts.findIndex((part, i) => i > after && i < searchEnd && test(part));
  const found = find(0, isStreetPart);
  if (found !== -1) {
    const certainIndex = mayNameBuildingOrEstate(parts[found]!) ? find(found, isCertainStreetPart) : -1;
    return certainIndex === -1 ? found : certainIndex;
  }
  const certainIndex = find(0, isCertainStreetPart);
  if (certainIndex !== -1 || !anyForm) return certainIndex;
  const nonCentreIndex = find(0, (part) => isStreetPartInAnyForm(part) && !ENDS_IN_CENTRE_STREET_TYPE.test(part));
  return nonCentreIndex !== -1 ? nonCentreIndex : find(0, isStreetPartInAnyForm);
}

/**
 * What a first part that isn't a #234 street is, for {@link streetLineOf}:
 * a plain unit or level ({@link PLAIN_UNIT}), a postal box, a building, or
 * "maybe street": any other first part #234 reads as a unit or level, which
 * might be the street itself. Undefined when it's none of these, so it's
 * the whole street line.
 */
function firstPartKind(part: string): "unit" | "postal box" | "building" | "maybe street" | undefined {
  if (POSTAL_BOX.test(part)) return "postal box";
  if (PLAIN_UNIT.test(part)) return "unit";
  if (isUnitOrLevelAsIn234(part)) return "maybe street";
  return BUILDING_NAME.test(part) ? "building" : undefined;
}

/**
 * The street line of a Connecteam location `address`.
 *
 * #234: the first comma-separated part, unless that part is a unit or level
 * ("Unit 3", "Level 2") and not itself a street. Then the street line runs on
 * to the first street part before the part that holds the state and
 * postcode: "Unit 3, 100 Sample Street, Sampleville VIC 3000" keeps "Unit 3,
 * 100 Sample Street". A suburb in its own part, just before a part holding
 * only the state and postcode, is never taken for the street (unless it's a
 * numbered street). Empty parts (a doubled or leading comma) are skipped.
 *
 * #247 changes this only where #234's value is wrong, and only for a first
 * part that is plainly a unit or level, a postal box, or a building. Every
 * other first part #234 reads as a unit ("maybe street": "Lot 5 Sample Cr",
 * "Shop 12 Sample Mall", "Unit 4 Sample Heights") maps exactly as #234 maps
 * it ({@link streetLineAsIn234}): it might be the street itself, or a unit in
 * a named complex, and the text can't tell which. For those three kinds:
 * - The locality can be written without a state, with the state or postcode
 *   in its own part, with dots ("Vic.", "N.S.W."), with "Australia" after it
 *   and no comma, or postcode first. These are read only when no part ends
 *   in a state and postcode as #234 reads one.
 * - The street is found by {@link findStreetIndex}: "Unit 3, Sample Court,
 *   100 Sample Street" keeps all three. After a unit only, a street in any
 *   form counts too: "Unit 3, Sample Mall, …" keeps the mall.
 * - A building named first ("Sample Shopping Centre") has a certain street
 *   after it joined on.
 * - A postal box first ("PO Box 12") is dropped when a street #234 reads, or
 *   a certain street, follows it.
 */
function streetLineOf(address: string): string {
  const parts = address.split(",").map((part) => part.trim()).filter((part) => part !== "");
  const firstPart = parts[0] ?? "";
  if (isStreetPart(firstPart)) return firstPart;
  const firstKind = firstPartKind(firstPart);
  if (firstKind === undefined) return firstPart;
  if (firstKind === "maybe street") return streetLineAsIn234(parts);
  const searchEnd = streetSearchEnd(parts);
  if (searchEnd === -1) return firstPart;
  const streetIndex = findStreetIndex(parts, searchEnd, firstKind === "unit");
  if (streetIndex === -1) return firstPart;
  // A building takes only a certain street after it
  if (firstKind === "building" && !isCertainStreetPart(parts[streetIndex]!)) return firstPart;
  return parts.slice(firstKind === "postal box" ? 1 : 0, streetIndex + 1).join(", ");
}

export function phoneAu(v: unknown): string {
  return readPhoneAu(v).e164;
}

/** What {@link readPhoneAu} reads a phone number as. */
export interface PhoneReading {
  /** The number as {@link phoneAu} sends it. */
  e164: string;
  /** No country was written, so it was read as Australian. */
  local: boolean;
}

/**
 * A phone number as {@link phoneAu} reads it, and whether a country was
 * written (`+`, `61`, or a dial-out prefix) or not (`local`, read as
 * Australian). The link stage's compare needs the second: `021 …` read as
 * Australian may be the same number as an overseas one.
 */
export function readPhoneAu(v: unknown): PhoneReading {
  const raw = asString(v).trim();
  const allDigits = raw.replace(/[^\d]/g, "");
  const prefixLength = dialOutPrefixLength(raw);
  const countryWritten = raw.startsWith("+") || prefixLength > 0;
  const stripped = allDigits.slice(prefixLength);
  if (stripped.length < 6) {
    throw new TransformError(`"${raw}" does not look like a phone number`);
  }
  if (countryWritten && stripped.startsWith("0")) {
    // `+0044 …`, `+0412 …`, `0011 0412 …`: which number it means is a guess.
    const after = prefixLength > 0 ? "the dial-out prefix" : "the +";
    throw new TransformError(`"${raw}" has no country code after ${after}: none starts with 0`);
  }
  if (!countryWritten && stripped.startsWith("00")) {
    // No Australian number starts 00, so it's a dial-out prefix mistyped
    // (`001 44 …`) or another country's: which number it means is a guess.
    throw new TransformError(`"${raw}" starts 00 but not with Australia's dial-out prefix (0011) or 0061`);
  }
  if (countryWritten || stripped.startsWith("61")) return { e164: withoutAuTrunkZero(`+${stripped}`), local: false };
  if (stripped.startsWith("0")) return { e164: `+61${stripped.slice(1)}`, local: true };
  throw new TransformError(`"${raw}" is not a recognisable Australian or international number`);
}

/**
 * How many leading digits are a dial-out prefix that means what a typed +
 * does: Australia's 0011 (and 0014/15/18/19 through a chosen carrier), or the
 * 00 of 0061 (00 is other countries' prefix, so only before Australia's
 * code). Read as written, so `001 44 …` isn't taken as 0014 with a space
 * moved. Spaces, dashes and brackets may come before it and between 00 and
 * 61 (`(0011) 44 …`, `00 (61) …`), and so may a + (`+ 0011 44 …`, #238): no
 * country code starts with 0, so a + then 00 can only be a prefix.
 */
function dialOutPrefixLength(raw: string): number {
  const lead = /^\+?[\s()-]*/.exec(raw)?.[0] ?? "";
  const rest = raw.slice(lead.length);
  if (/^001[14589]/.test(rest)) return 4;
  if (/^00[\s()-]*61/.test(rest)) return 2;
  return 0;
}

/**
 * Australia's trunk 0 isn't dialled after +61 (`+61 (0)4…`, `+61 04…`).
 * Digits are counted, not spaces: a 0 then nine digits. Only Australia's:
 * another country's (0) stays, as Italy dials it.
 */
function withoutAuTrunkZero(e164: string): string {
  return e164.replace(/^\+610(?=\d{9}$)/, "+61");
}

export function mapEnum(value: string, table: Readonly<Record<string, string>>): string {
  const hit = table[value];
  if (hit === undefined) {
    throw new TransformError(
      `"${value}" is not one of the expected values: ${Object.keys(table).join(", ")}`,
    );
  }
  return hit;
}

export function yesNo(v: unknown): boolean {
  const s = (typeof v === "string" ? v : dropdownValue(v)).trim().toLowerCase();
  if (s === "yes") return true;
  if (s === "no") return false;
  throw new TransformError(`expected "Yes" or "No", got "${String(v)}"`);
}
