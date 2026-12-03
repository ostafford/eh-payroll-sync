/**
 * #234's street line, frozen exactly as it shipped (commit e9e99cf,
 * src/mapping/transforms.ts lines 134–211). test/street-line-baseline.test.ts
 * compares today's mapping with it, so an address #234 maps correctly keeps
 * the same value, and no Linked employee's Baseline moves (#247).
 *
 * Don't edit this file to make a test pass. A difference from it is a
 * Baseline move: change the mapping, or, if the move is intended, say so in
 * that test and in the RUNBOOK's upgrade notes.
 */

/**
 * A comma-separated part that ends in an Australian state or territory and a
 * postcode ("Sampleville VIC 3000", "VIC 3000", "Sampleville Victoria 3000"):
 * where the locality starts, so the street line ends before it.
 */
const STATE_AND_POSTCODE =
  /\b(?:NSW|VIC|QLD|SA|WA|TAS|NT|ACT|New South Wales|Victoria|Queensland|South Australia|Western Australia|Tasmania|Northern Territory|Australian Capital Territory)\s+\d{4}$/i;

/** A part holding only a state or territory and a postcode ("VIC 3000"), with the suburb in the part before it. */
const STATE_AND_POSTCODE_ONLY = new RegExp(`^${STATE_AND_POSTCODE.source}`, "i");

/**
 * A street number followed by a name: "100 Sample Street", "3/100 Sample
 * Street", "100-102 Sample Street", "1A Sample Street". Not a floor ordinal
 * ("2nd Floor") or a number on its own ("3", "12A").
 */
const STREET_NUMBER_AND_NAME = /^\d+[a-z]?(?:[/-]\d+[a-z]?)*\s+\S/i;

/** A part ending in a street type, with or without a number: "Sample Road", "Lot 5 Sample Road". */
const ENDS_IN_STREET_TYPE =
  /\b(?:Street|St|Road|Rd|Avenue|Ave|Av|Lane|Ln|Drive|Dr|Highway|Hwy|Court|Ct|Place|Pl|Crescent|Cres|Way|Parade|Pde|Boulevard|Blvd|Bvd|Close|Cl|Terrace|Tce|Circuit|Cct|Grove|Gr|Square|Sq|Esplanade|Esp|Track|Trail|Rise|Row|Mews|Walk|Promenade|Loop|Alley|Arcade|Freeway|Fwy|Parkway|Pkwy)\.?(?:\s+(?:North|South|East|West|N|S|E|W))?$/i;

/** A comma-separated part that holds a street: a numbered street, or one ending in a street type. */
function isStreetPart(part: string): boolean {
  return STREET_NUMBER_AND_NAME.test(part) || ENDS_IN_STREET_TYPE.test(part);
}

/** A floor named without a number: "Ground Floor", "Lower Ground", "Basement", "Mezzanine Level". */
const FLOOR_NAME = /^(?:(?:lower|upper)\s+)?(?:ground|basement|mezzanine|lobby|penthouse)(?:\s+(?:floor|level))?$/i;

/**
 * A first part that reads as a unit or level rather than a street: it holds
 * a number ("Unit 3", "Level 2", "1st Floor", "Shop G12", "3"), is a named
 * floor, or is a single letter ("G"). A first part with no number could be an
 * unnumbered street the street-type list doesn't know ("Broadway", "The
 * Strand"), so it isn't treated as a unit or level.
 */
function isUnitOrLevel(part: string): boolean {
  return /\d/.test(part) || FLOOR_NAME.test(part) || /^[a-z]$/i.test(part);
}

/**
 * The street line of a Connecteam location `address` (#234). When the first
 * comma-separated part is a unit or level ("Unit 3", "Level 2") and not
 * itself a street, the street line runs on to the first street part before
 * the part that holds the state and postcode: "Unit 3, 100 Sample Street,
 * Sampleville VIC 3000" keeps "Unit 3, 100 Sample Street", and "Level 2,
 * Sample Tower, 100 Sample Street, …" keeps all three. A suburb in its own
 * part, just before a part holding only the state and postcode, is never
 * taken for the street (unless it's a numbered street).
 *
 * Otherwise it's the first part, as the first-comma cut always gave: a first
 * part that is a street, or isn't a unit or level; no state-and-postcode
 * part; or no street part before it. The one change there is that empty
 * parts (a doubled or leading comma) are skipped, so ", 100 Sample Street"
 * gives "100 Sample Street", not a blank street line.
 *
 * A first part that holds a number but is a street this doesn't recognise
 * ("Shop 12 Sample Mall", "Highway 1", "Sample Street 12") can still have a
 * later part joined on when that part is numbered or ends in a street type.
 * So can a postal box ("PO Box 12, 100 Sample Street"). #247 tracks both.
 */
export function streetLineOf234(address: string): string {
  const parts = address.split(",").map((part) => part.trim()).filter((part) => part !== "");
  const firstPart = parts[0] ?? "";
  if (isStreetPart(firstPart) || !isUnitOrLevel(firstPart)) return firstPart;
  const localityIndex = parts.findIndex((part, i) => i > 0 && STATE_AND_POSTCODE.test(part));
  if (localityIndex === -1) return firstPart;
  // With only the state and postcode in the locality part, the part before
  // it is the suburb ("Wattle Grove"), unless it's a numbered street, so the
  // search for the street stops before it.
  const suburbOnItsOwn =
    STATE_AND_POSTCODE_ONLY.test(parts[localityIndex]!) && !STREET_NUMBER_AND_NAME.test(parts[localityIndex - 1]!);
  const streetSearchEnd = suburbOnItsOwn ? localityIndex - 1 : localityIndex;
  const streetIndex = parts.findIndex((part, i) => i > 0 && i < streetSearchEnd && isStreetPart(part));
  if (streetIndex === -1) return firstPart;
  return parts.slice(0, streetIndex + 1).join(", ");
}
