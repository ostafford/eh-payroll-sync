import { describe, it, expect } from "vitest";
import { locationField } from "../src/mapping/transforms.js";
import { streetLineOf234 } from "./fixtures/street-line-234.js";

/**
 * #247's promise, checked against #234's street line frozen as it shipped
 * (test/fixtures/street-line-234.ts): an address #234 maps correctly maps to
 * the same value, so no Linked employee's Baseline moves.
 *
 * #247 changes a street line only when the first part is plainly a unit
 * ("Unit 3"), a postal box, or a building name. Every other first part must
 * map exactly as #234 maps it, for every address built from it. The first
 * parts below are written out by hand, not taken from the mapping's own
 * lists, so a street the lists don't know ("Lot 5 Sample Cr", a typo) is
 * checked too.
 *
 * A failure here is a Baseline move, not a test to update: change the
 * mapping, or, if the move is intended, take that first part out of these
 * lists with a comment saying why, and add it to the RUNBOOK's upgrade notes.
 */

const streetLine = (address: string) => locationField({ address }, "streetLine");

/** First parts that might be the street itself, or a unit in a named complex. */
const NOT_A_PLAIN_UNIT = [
  ...["Lot 5", "Villa 2", "Site 12", "Bay 4", "Berth 12", "Unit 4", "Shop 12", "Kiosk 3", "Apt 5", "Level 2"]
    .flatMap((prefix) => [
      "Sample Cr", "Sample Green", "Sample Gardens", "Sample Glade", "Sample Raod", "Sample Heights",
      "Sample Hts", "Sample Pt", "Sample Mall", "Sample Park", "Sample Court", "Sample Rd (Lot 7)",
      "The Corso", "Sample Way Nth", "Sample Street 12", "Sample Court 3", "Sample Plaza (Upstairs)",
    ].map((name) => `${prefix} ${name}`)),
  "#12 Sample Gardens", "No. 12 Sample Gardens", "100A-B Sample Heights", "Sample Grove 12",
  "Sample Court (Unit 3)", "Highway 1", "M1 Motorway", "State Route 20", "Lot 3 Highway 1",
  "Cnr Sample Rd & Highway 31", "Shop 3 Gr Floor", "Unit 3 Sample Court 12",
];

/** First parts that are a street as #234 reads one. */
const STREET_FIRST = ["100 Sample Street", "3/100 Sample Street", "Sample Road", "Lot 5 Sample Road", "Shop 3 Sample Arcade"];

/** Unnumbered first parts that aren't a building name: possibly a street the lists don't know. */
const UNNUMBERED = ["Broadway", "The Strand", "Sample Mall", "Sample Gardens"];

/** Parts that can come between the first part and the locality. */
const MIDDLE = [
  "100 Sample Street", "Sample Court", "Sample Road", "2 Sample Estate", "Sample Tower", "Level 2",
  "Sample Plaza", "Broadway", "12 Sample Mall", "Sample Ridge", "Wattle Grove", "Highway 1",
];

/** The locality, as #234 reads it and in each form #247 adds. */
const LOCALITY = [
  "Sampleville VIC 3000", "Sampleville VIC 3000, Australia", "VIC 3000", "Sampleville, VIC 3000",
  "Sampleville 3000", "Sampleville, VIC, 3000", "Sampleville Vic. 3000", "Sampleville 3000 VIC",
];

/** Every address of one to three parts before the locality, starting with `first`. */
function addressesStartingWith(first: string): string[] {
  return LOCALITY.flatMap((locality) => [
    `${first}, ${locality}`,
    ...MIDDLE.flatMap((middle) => [
      `${first}, ${middle}, ${locality}`,
      ...MIDDLE.map((next) => `${first}, ${middle}, ${next}, ${locality}`),
    ]),
  ]);
}

/** The addresses among `firsts` whose street line differs from #234's. */
function movedFrom234(firsts: string[]): string[] {
  return firsts
    .flatMap(addressesStartingWith)
    .filter((address) => streetLine(address) !== streetLineOf234(address))
    .map((address) => `${address}: "${streetLineOf234(address)}" -> "${streetLine(address)}"`);
}

describe("street line against #234's, frozen (#247)", () => {
  it("maps every address whose first part isn't plainly a unit exactly as #234 does", () => {
    expect(movedFrom234(NOT_A_PLAIN_UNIT).slice(0, 5)).toEqual([]);
  });

  it("maps every address whose first part is a street, or unnumbered, exactly as #234 does", () => {
    expect(movedFrom234([...STREET_FIRST, ...UNNUMBERED]).slice(0, 5)).toEqual([]);
  });

  it("keeps a join #234 ends on a certain street, after a plain unit", () => {
    const certain = /^(?:100 Sample Street|12 Sample Mall|Highway 1)$/;
    const moved = ["Unit 3", "Shop 1-3", "Level 2", "3", "G", "Ground Floor"]
      .flatMap(addressesStartingWith)
      .filter((address) => {
        const before = streetLineOf234(address);
        return before.includes(",") && certain.test(before.split(", ").pop()!) && streetLine(address) !== before;
      });
    expect(moved.slice(0, 5)).toEqual([]);
  });
});
