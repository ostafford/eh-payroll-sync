import { describe, it, expect } from "vitest";
import {
  TransformError,
  trimString,
  lowerTrim,
  dateDmyToIso,
  zeroPad,
  digits,
  dropdownValue,
  locationField,
  phoneAu,
  mapEnum,
  yesNo,
  decimalNumber,
} from "../src/mapping/transforms.js";

describe("trimString / lowerTrim", () => {
  it("trims surrounding whitespace", () => {
    expect(trimString("  Stafford ")).toBe("Stafford");
    expect(lowerTrim("  Okky.Stafford@Example.COM ")).toBe("okky.stafford@example.com");
  });
  it("rejects non-strings and blanks", () => {
    expect(() => trimString(null)).toThrow(TransformError);
    expect(() => trimString("   ")).toThrow(TransformError);
    expect(() => trimString(42)).toThrow(TransformError);
  });
});

describe("dateDmyToIso", () => {
  it("converts DD/MM/YYYY to ISO", () => {
    expect(dateDmyToIso("20/11/1990")).toBe("1990-11-20");
    expect(dateDmyToIso("03/03/2026")).toBe("2026-03-03");
  });
  it("accepts single-digit day/month", () => {
    expect(dateDmyToIso("3/3/2026")).toBe("2026-03-03");
  });
  it("rejects ISO input, impossible dates and junk", () => {
    expect(() => dateDmyToIso("2026-03-03")).toThrow(TransformError);
    expect(() => dateDmyToIso("31/02/2020")).toThrow(TransformError);
    expect(() => dateDmyToIso("01/13/2020")).toThrow(TransformError);
    expect(() => dateDmyToIso("")).toThrow(TransformError);
    expect(() => dateDmyToIso(null)).toThrow(TransformError);
  });
});

describe("zeroPad", () => {
  it("pads shorter numeric strings", () => {
    expect(zeroPad("663123", 6)).toBe("663123");
    expect(zeroPad("812", 6)).toBe("000812");
    expect(zeroPad(3065, 4)).toBe("3065");
    expect(zeroPad(810, 4)).toBe("0810");
  });
  it("rejects over-length and non-digits", () => {
    expect(() => zeroPad("1234567", 6)).toThrow(TransformError);
    expect(() => zeroPad("12a", 6)).toThrow(TransformError);
    expect(() => zeroPad("", 6)).toThrow(TransformError);
    expect(() => zeroPad(null, 6)).toThrow(TransformError);
  });
});

describe("digits", () => {
  it("strips spaces and hyphens, keeps leading zeros", () => {
    expect(digits("123 456 789")).toBe("123456789");
    expect(digits("012-345")).toBe("012345");
    expect(digits("  0093 ")).toBe("0093");
    expect(digits(842959736)).toBe("842959736");
  });
  it("rejects values with letters or nothing left", () => {
    expect(() => digits("12a34")).toThrow(TransformError);
    expect(() => digits("")).toThrow(TransformError);
    expect(() => digits("--")).toThrow(TransformError);
  });
});

describe("dropdownValue", () => {
  it("reads the value from a single-select Connecteam dropdown", () => {
    expect(dropdownValue([{ id: 0, value: "Male" }])).toBe("Male");
    expect(dropdownValue([{ id: 3, value: "VIC" }])).toBe("VIC");
  });
  it("tolerates an already-plain string", () => {
    expect(dropdownValue("FullTime")).toBe("FullTime");
  });
  it("rejects empty, multi-select and wrong shapes", () => {
    expect(() => dropdownValue([])).toThrow(TransformError);
    expect(() => dropdownValue([{ id: 1, value: "A" }, { id: 2, value: "B" }])).toThrow(TransformError);
    expect(() => dropdownValue(null)).toThrow(TransformError);
    expect(() => dropdownValue([{ id: 1 }])).toThrow(TransformError);
  });
});

describe("locationField", () => {
  const streetLine = (address: string) => locationField({ address }, "streetLine");
  const loc = { address: "425 Smith St, Fitzroy VIC 3065, Australia", latitude: -37.79, longitude: 144.98, zipcode: "3065" };
  it("returns the full address or just the street line", () => {
    expect(locationField(loc, "full")).toBe("425 Smith St, Fitzroy VIC 3065, Australia");
    expect(locationField(loc, "streetLine")).toBe("425 Smith St");
  });

  // #234: the street line kept only the text before the first comma, so a
  // unit or level written before the street ("Unit 3, 100 Sample Street")
  // lost the street itself. When the first part isn't a street, the street
  // line now runs on to the first street part before the state and postcode.
  it("keeps a unit or level (and any building after it) written before the street", () => {
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville VIC 3000, Australia")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Level 2, 100 Sample Street, Sampleville VIC 3000, Australia")).toBe("Level 2, 100 Sample Street");
    expect(streetLine("Suite 5, Level 2, 100 Sample Street, Sampleville VIC 3000")).toBe("Suite 5, Level 2, 100 Sample Street");
    expect(streetLine("Apt 4B, 100 Sample Street, Sampleville NSW 2000")).toBe("Apt 4B, 100 Sample Street");
    expect(streetLine("Flat 2, 100 Sample Street, Sampleville WA 6000")).toBe("Flat 2, 100 Sample Street");
    expect(streetLine("Lot 7, 100 Sample Road, Sampleville SA 5000")).toBe("Lot 7, 100 Sample Road");
    expect(streetLine("Ground Floor, 100 Sample Street, Sampleville TAS 7000")).toBe("Ground Floor, 100 Sample Street");
    expect(streetLine("U 3, 100 Sample Street, Sampleville NT 0800")).toBe("U 3, 100 Sample Street");
    expect(streetLine("L2, 100 Sample Street, Sampleville ACT 2600")).toBe("L2, 100 Sample Street");
    expect(streetLine("3, 100 Sample Street, Sampleville QLD 4000")).toBe("3, 100 Sample Street");
    expect(streetLine("Suite 1.02, 100 Sample Street, Sampleville VIC 3000")).toBe("Suite 1.02, 100 Sample Street");
    expect(streetLine("Shop G12, 100 Sample Street, Sampleville VIC 3000")).toBe("Shop G12, 100 Sample Street");
    expect(streetLine("Shop T-12, 100 Sample Street, Sampleville VIC 3000")).toBe("Shop T-12, 100 Sample Street");
    expect(streetLine("1st Floor, 100 Sample Street, Sampleville VIC 3000")).toBe("1st Floor, 100 Sample Street");
    expect(streetLine("Lower Ground Floor, 100 Sample Street, Sampleville VIC 3000")).toBe("Lower Ground Floor, 100 Sample Street");
    expect(streetLine("G, 100 Sample Street, Sampleville VIC 3000")).toBe("G, 100 Sample Street");
    expect(streetLine("12A, 100 Sample Street, Sampleville VIC 3000")).toBe("12A, 100 Sample Street");
    expect(streetLine("Factory 3, 100 Sample Road, Sampleville VIC 3000")).toBe("Factory 3, 100 Sample Road");
    expect(streetLine("Warehouse 3, 100 Sample Road, Sampleville VIC 3000")).toBe("Warehouse 3, 100 Sample Road");
    expect(streetLine("Unit #3, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit #3, 100 Sample Street");
    expect(streetLine("Unit 3, 2nd Floor, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, 2nd Floor, 100 Sample Street");
    expect(streetLine("Level 2, Sample Tower, 100 Sample Street, Sampleville VIC 3000")).toBe("Level 2, Sample Tower, 100 Sample Street");
    // A street part with no leading number
    expect(streetLine("Unit 3, Lot 5 Sample Road, Sampleville VIC 3000")).toBe("Unit 3, Lot 5 Sample Road");
    expect(streetLine("Unit 3, RMB 1234 Sample Road, Sampleville VIC 3000")).toBe("Unit 3, RMB 1234 Sample Road");
    expect(streetLine("Unit 3, Cnr Sample St & Other Rd, Sampleville VIC 3000")).toBe("Unit 3, Cnr Sample St & Other Rd");
    // Anything after the street, before the suburb, is dropped
    expect(streetLine("Unit 3, 100 Sample Street, 2 Sample Estate, Sampleville VIC 3000")).toBe("Unit 3, 100 Sample Street");
    // The suburb in its own part, before a part holding only state and postcode
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville, VIC 3000, Australia")).toBe("Unit 3, 100 Sample Street");
    // No suburb: the numbered street sits right before the state and postcode
    expect(streetLine("Unit 3, 100 Sample Street, VIC 3000")).toBe("Unit 3, 100 Sample Street");
    // The state written out, and lower case
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville Victoria 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("unit 3, 100 Sample Street, sampleville vic 3000")).toBe("unit 3, 100 Sample Street");
  });

  it("skips empty parts left by a doubled or leading comma", () => {
    expect(streetLine("Unit 3,, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine(", 100 Sample Street, Sampleville VIC 3000")).toBe("100 Sample Street");
  });

  // An address that maps correctly today must map to exactly the same value,
  // or every Linked employee holding one would see their Baseline move and a
  // sync would resend their residential address.
  it("maps the demo's form, and any address whose first part is a street, as it did before", () => {
    // Demo form: "<number> <street>, <suburb> <state> <postcode>, <country>"
    expect(streetLine("425 Smith St, Fitzroy VIC 3065, Australia")).toBe("425 Smith St");
    expect(streetLine("12 Example Rd, Coburg VIC 3058, Australia")).toBe("12 Example Rd");
    // Other forms whose first part is already the whole street line
    expect(streetLine("3/100 Sample Street, Sampleville VIC 3000, Australia")).toBe("3/100 Sample Street");
    expect(streetLine("100-102 Sample Street, Sampleville VIC 3000")).toBe("100-102 Sample Street");
    expect(streetLine("1A Sample Street, Sampleville VIC 3000")).toBe("1A Sample Street");
    expect(streetLine("Unit 3 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3 100 Sample Street");
    expect(streetLine("Level 2 100 Sample Street, Sampleville VIC 3000")).toBe("Level 2 100 Sample Street");
    expect(streetLine("100 Sample Street, Sampleville, VIC 3000, Australia")).toBe("100 Sample Street");
    expect(streetLine("100 Sample Street, VIC 3000")).toBe("100 Sample Street");
    expect(streetLine("  100 Sample Street ,  Sampleville VIC 3000 ")).toBe("100 Sample Street");
    // A part after the street, before the suburb, even a numbered one
    expect(streetLine("100 Sample Street, Sample Estate, Sampleville VIC 3000")).toBe("100 Sample Street");
    expect(streetLine("100 Sample Street, 2 Sample Estate, Sampleville VIC 3000")).toBe("100 Sample Street");
    expect(streetLine("100 Sample Street, 2nd Floor, Sampleville VIC 3000")).toBe("100 Sample Street");
    expect(streetLine("100 Sample Street, 1 Sample Plaza, Sampleville VIC 3000, Australia")).toBe("100 Sample Street");
    expect(streetLine("100 Sample Street, 12A, Sampleville VIC 3000")).toBe("100 Sample Street");
    // A street with no number
    expect(streetLine("Sample Road, Sample Estate, Sampleville VIC 3000")).toBe("Sample Road");
    expect(streetLine("Sample Road, 2 Sample Estate, Sampleville VIC 3000")).toBe("Sample Road");
    expect(streetLine("Sample Road North, 2 Sample Estate, Sampleville VIC 3000")).toBe("Sample Road North");
    expect(streetLine("Level Crossing Road, Sampleville VIC 3000")).toBe("Level Crossing Road");
    expect(streetLine("Shop Lane, Sampleville VIC 3000")).toBe("Shop Lane");
    expect(streetLine("Sample Shopping Centre, Sampleville VIC 3000")).toBe("Sample Shopping Centre");
    expect(streetLine("PO Box 12, Sampleville VIC 3000")).toBe("PO Box 12");
    // An unnumbered street the street-type list doesn't know, then the suburb
    // in its own part: the suburb isn't joined on, even one ending in a
    // street type ("Wattle Grove")
    expect(streetLine("Broadway, Wattle Grove, NSW 2173")).toBe("Broadway");
    expect(streetLine("The Strand, Kelvin Grove, Brisbane QLD 4059")).toBe("The Strand");
    expect(streetLine("Sample Mall, Wattle Grove, NSW 2173")).toBe("Sample Mall");
    expect(streetLine("Unit 3 Sample Mall, Wattle Grove, NSW 2173")).toBe("Unit 3 Sample Mall");
  });

  it("falls back to the first part when there's no postcode, no street before it, or no unit or level first", () => {
    expect(streetLine("100 Sample Street, Sampleville")).toBe("100 Sample Street");
    expect(streetLine("100 Sample Street")).toBe("100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville")).toBe("Unit 3");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville, VIC")).toBe("Unit 3");
    expect(streetLine("Unit 3, Sampleville VIC 3000, Australia")).toBe("Unit 3");
    expect(streetLine("Unit 3, Sample Estate, Sampleville VIC 3000")).toBe("Unit 3");
    expect(streetLine("Unit 3")).toBe("Unit 3");
    // A first part with no number that isn't a floor name or a building
    // could be a street the street-type list doesn't know, so it's kept
    expect(streetLine("Sample Mall, 100 Sample Street, Sampleville VIC 3000")).toBe("Sample Mall");
    expect(streetLine("Sample Gardens, 100 Sample Street, Sampleville VIC 3000")).toBe("Sample Gardens");
  });

  // #247: forms #234 still cut at the first comma.
  it("finds the locality however the state and postcode are written (#247)", () => {
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville VIC 3000 Australia")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville VIC, 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville, VIC, 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville, 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville Vic. 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville N.S.W. 2000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Unit 3, 100 Sample Street, Sampleville 3000 VIC")).toBe("Unit 3, 100 Sample Street");
    // A unit number written as two numbers, or a range
    expect(streetLine("Unit 3/4, 100 Sample Street, Sampleville, VIC, 3000")).toBe("Unit 3/4, 100 Sample Street");
    expect(streetLine("Shop 1-3, 100 Sample Street, Sampleville 3000")).toBe("Shop 1-3, 100 Sample Street");
    expect(streetLine("Suite 101 - 102, 100 Sample Street, Sampleville Vic. 3000")).toBe("Suite 101 - 102, 100 Sample Street");
    expect(streetLine("Shops 3-4, Sample Mall, Sampleville VIC 3000")).toBe("Shops 3-4, Sample Mall");
    // The suburb in its own part is still never the street
    expect(streetLine("Unit 3, Sample Road, Wattle Grove, VIC, 3000")).toBe("Unit 3, Sample Road");
    expect(streetLine("Unit 3, Sample Road, Wattle Grove, 3000")).toBe("Unit 3, Sample Road");
    expect(streetLine("Unit 3, Wattle Grove, VIC, 3000")).toBe("Unit 3");
    expect(streetLine("Unit 3, Wattle Grove, 3000 VIC")).toBe("Unit 3");
  });

  it("recognises more street types, directions and number forms after a unit (#247)", () => {
    const types = [
      "Mall", "Quay", "Wharf", "Glen", "Vista", "Heights", "Ridge", "Point", "Bend",
      "Chase", "Corso", "Concourse", "Boardwalk", "Strand", "Broadway", "Motorway",
    ];
    for (const type of types) {
      expect(streetLine(`Unit 3, Sample ${type}, Sampleville VIC 3000`)).toBe(`Unit 3, Sample ${type}`);
    }
    expect(streetLine("Unit 3, Sample Plaza, Sampleville VIC 3000")).toBe("Unit 3, Sample Plaza");
    expect(streetLine("Unit 3, Sample Way Nth, Sampleville VIC 3000")).toBe("Unit 3, Sample Way Nth");
    expect(streetLine("Unit 3, Sample Glen Sth, Sampleville VIC 3000")).toBe("Unit 3, Sample Glen Sth");
    expect(streetLine("Unit 3, Highway 1, Sampleville VIC 3000")).toBe("Unit 3, Highway 1");
    expect(streetLine("Unit 3, State Route 20, Sampleville VIC 3000")).toBe("Unit 3, State Route 20");
    expect(streetLine("Unit 3, M1 Motorway, Sampleville VIC 3000")).toBe("Unit 3, M1 Motorway");
    expect(streetLine("Unit 3, Lot 12 Sample Mall, Sampleville VIC 3000")).toBe("Unit 3, Lot 12 Sample Mall");
    expect(streetLine("Unit 3, Sample Rd (Lot 7), Sampleville VIC 3000")).toBe("Unit 3, Sample Rd (Lot 7)");
    expect(streetLine("Unit 3, Cnr Sample Rd & Highway 31, Sampleville VIC 3000")).toBe("Unit 3, Cnr Sample Rd & Highway 31");
    expect(streetLine("Unit 3, Sample Street 12, Sampleville VIC 3000")).toBe("Unit 3, Sample Street 12");
    expect(streetLine("Unit 3, Freeway A2, Sampleville VIC 3000")).toBe("Unit 3, Freeway A2");
    expect(streetLine("Unit 3, Tourist Route 5, Sampleville VIC 3000")).toBe("Unit 3, Tourist Route 5");
    // A shopping centre named before an unnumbered street: the street is the line's end
    expect(streetLine("Shop 3, Sample Plaza, Broadway, Sampleville NSW 2000")).toBe("Shop 3, Sample Plaza, Broadway");
  });

  it("prefers a certain street over a building or estate name before it (#247)", () => {
    expect(streetLine("Unit 3, Sample Court, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, Sample Court, 100 Sample Street");
    expect(streetLine("Shop 3, Sample Plaza, 100 Sample Street, Sampleville VIC 3000")).toBe("Shop 3, Sample Plaza, 100 Sample Street");
    expect(streetLine("Unit 3, 2 Sample Estate, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, 2 Sample Estate, 100 Sample Street");
    // A numbered part with no street type is taken for an estate or complex, too
    expect(streetLine("Unit 3, 12 Sample Gardens, Lot 5 Sample Road, Sampleville VIC 3000")).toBe("Unit 3, 12 Sample Gardens, Lot 5 Sample Road");
  });

  it("keeps a building named first when a certain street follows (#247)", () => {
    expect(streetLine("Sample Shopping Centre, 100 Sample Street, Sampleville VIC 3000")).toBe("Sample Shopping Centre, 100 Sample Street");
    expect(streetLine("Sample Tower, Level 2, 100 Sample Street, Sampleville VIC 3000")).toBe("Sample Tower, Level 2, 100 Sample Street");
    expect(streetLine("Sample House, 12 Sample Road, Sampleville VIC 3000")).toBe("Sample House, 12 Sample Road");
    expect(streetLine("Sample Chambers, 12 Sample Mall, Sampleville VIC 3000")).toBe("Sample Chambers, 12 Sample Mall");
    // Only a certain street: an unnumbered part after it may be its estate
    expect(streetLine("Sample Shopping Centre, Sample Road, Sampleville VIC 3000")).toBe("Sample Shopping Centre");
    expect(streetLine("Sample House, 2 Sample Estate, Sampleville VIC 3000")).toBe("Sample House");
  });

  it("drops a postal box written before the street (#247)", () => {
    expect(streetLine("PO Box 12, 100 Sample Street, Sampleville VIC 3000")).toBe("100 Sample Street");
    expect(streetLine("P.O. Box 12, 100 Sample Street, Sampleville VIC 3000")).toBe("100 Sample Street");
    expect(streetLine("GPO Box 12, Unit 3, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, 100 Sample Street");
    expect(streetLine("Locked Bag 5, 100 Sample Street, Sampleville VIC 3000")).toBe("100 Sample Street");
    expect(streetLine("CMB 12, Sample Road, Sampleville VIC 3000")).toBe("Sample Road");
    // No street after it: the box is all there is, as before
    expect(streetLine("PO Box 12, Sampleville VIC 3000")).toBe("PO Box 12");
    expect(streetLine("PO Box 12, Sample Estate, Sampleville VIC 3000")).toBe("PO Box 12");
    // Only onto a street #234 reads, or a certain street: "Sample Heights" may be an estate
    expect(streetLine("PO Box 12, Sample Heights, Sampleville VIC 3000")).toBe("PO Box 12");
  });

  // A first part that might be the street itself, not a unit in front of it
  // ("Highway 1", "Shop 12 Sample Mall"), may also be a unit in a named
  // complex ("Sample Court (Unit 3)"), and the text can't tell them apart. So
  // it maps exactly as #234 maps it, even where #234 joins on a part that
  // isn't the street ("Shop 12 Sample Mall, Sample Arcade"): no #247 change
  // reaches it, and its Baseline doesn't move.
  it("maps any first part but a plain unit, postal box or building exactly as #234 does (#247)", () => {
    expect(streetLine("Shop 12 Sample Mall, Sample Arcade, Sampleville SA 5000")).toBe("Shop 12 Sample Mall, Sample Arcade");
    expect(streetLine("Shop 4 Sample Quay, Sample Walk, Sampleville NSW 2000")).toBe("Shop 4 Sample Quay, Sample Walk");
    expect(streetLine("Shop 12 Sample Mall, 2 Sample Estate, Sampleville VIC 3000")).toBe("Shop 12 Sample Mall, 2 Sample Estate");
    expect(streetLine("Highway 1, Wattle Grove, Sampleville VIC 3000")).toBe("Highway 1, Wattle Grove");
    expect(streetLine("M1 Motorway, Sample Grove, Sampleville VIC 3000")).toBe("M1 Motorway, Sample Grove");
    expect(streetLine("Sample Rd (Lot 7), Sample Vale Road, Sampleville VIC 3000")).toBe("Sample Rd (Lot 7), Sample Vale Road");
    expect(streetLine("Sample Street 12, Sample Grove, Sampleville VIC 3000")).toBe("Sample Street 12, Sample Grove");
    expect(streetLine("Cnr Sample Rd & Highway 31, Sample Park Drive, Sampleville VIC 3000")).toBe("Cnr Sample Rd & Highway 31, Sample Park Drive");
    expect(streetLine("Sample Court (Unit 3), Sample Road, Sampleville VIC 3000")).toBe("Sample Court (Unit 3), Sample Road");
    expect(streetLine("Sample Grove 12, Sample Road, Sampleville VIC 3000")).toBe("Sample Grove 12, Sample Road");
    // A street type neither list has, a short form or a typo: still the street,
    // so still as #234, not a plain unit for #247's wider readings to extend
    expect(streetLine("Lot 5 Sample Cr, Sample Ridge, Sampleville VIC 3000")).toBe("Lot 5 Sample Cr");
    expect(streetLine("Lot 5 Sample Green, Sample Heights, Sampleville VIC 3000")).toBe("Lot 5 Sample Green");
    expect(streetLine("Lot 5 Sample Gardens, Sample Point, Sampleville VIC 3000")).toBe("Lot 5 Sample Gardens");
    expect(streetLine("Lot 5 Sample Cr, Sample Plaza, Sampleville VIC 3000")).toBe("Lot 5 Sample Cr");
    expect(streetLine("Lot 5 Sample Glade, Highway 1, Sampleville VIC 3000")).toBe("Lot 5 Sample Glade");
    expect(streetLine("Villa 2 Sample Gardens, Sample Heights, Sampleville VIC 3000")).toBe("Villa 2 Sample Gardens");
    expect(streetLine("Site 12 Sample Park, Sample Ridge, Sampleville VIC 3000")).toBe("Site 12 Sample Park");
    expect(streetLine("Lot 5 Sample Raod, Sample Heights, Sampleville VIC 3000")).toBe("Lot 5 Sample Raod");
    // None of #247's wider readings reaches such a first part: an extra street
    // type, a locality written another way, or a certain street after a building name
    expect(streetLine("Highway 1, Sample Mall, Sampleville VIC 3000")).toBe("Highway 1");
    expect(streetLine("Shop 12 Sample Mall, Sample Arcade, Sampleville 3000")).toBe("Shop 12 Sample Mall");
    expect(streetLine("Highway 1, Sample Court, 100 Sample Street, Sampleville VIC 3000")).toBe("Highway 1, Sample Court");
    expect(streetLine("Sample Street 12-14, Sample Mall, Sampleville VIC 3000")).toBe("Sample Street 12-14");
  });

  // Each new form above could misfire on a street line #234 already gets
  // right. These map exactly as they did before #247.
  it("maps these as it did before #247, where each new reading could misfire", () => {
    // A shop in a centre, then a certain street: still joined
    expect(streetLine("Shop 3 Sample Plaza, 100 Sample Street, Sampleville VIC 3000")).toBe("Shop 3 Sample Plaza, 100 Sample Street");
    expect(streetLine("Shop 12 Sample Mall, 100 Sample Street, Sampleville VIC 3000")).toBe("Shop 12 Sample Mall, 100 Sample Street");
    expect(streetLine("Shop 3 Gr Floor, 100 Sample Street, Sampleville VIC 3000")).toBe("Shop 3 Gr Floor, 100 Sample Street");
    // A part ending in a 4-digit number isn't the locality while a state and postcode follow
    expect(streetLine("Unit 3, Sample Tower 1234, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, Sample Tower 1234, 100 Sample Street");
    // The first street part #234 found is kept when no certain street follows
    expect(streetLine("Unit 3, Sample Road, Sample Glen, Sampleville VIC 3000")).toBe("Unit 3, Sample Road");
    expect(streetLine("Unit 3, Sample Road, 2 Sample Estate, Sampleville VIC 3000")).toBe("Unit 3, Sample Road");
    expect(streetLine("Unit 3, Sample Road, Sample Grove, Sampleville VIC 3000")).toBe("Unit 3, Sample Road");
    expect(streetLine("Unit 3, 2 Sample Estate, Sampleville VIC 3000")).toBe("Unit 3, 2 Sample Estate");
    // A street part #234 found that is certainly a street isn't passed over for a later one
    expect(streetLine("Unit 3, Lot 5 Sample Road, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, Lot 5 Sample Road");
    expect(streetLine("Unit 3, Cnr Sample St & Other Rd, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, Cnr Sample St & Other Rd");
    // A part #234 didn't recognise, before the street it found, isn't taken instead
    expect(streetLine("Unit 3, Highway 1, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, Highway 1, 100 Sample Street");
    expect(streetLine("Unit 3, Sample Plaza, Sample Road, Sampleville VIC 3000")).toBe("Unit 3, Sample Plaza, Sample Road");
    // A unit in a complex named with a street type #234's list didn't have,
    // then the street: still joined, as #234 read it
    expect(streetLine("Unit 4 Sample Heights, Sample Road, Sampleville VIC 3000")).toBe("Unit 4 Sample Heights, Sample Road");
    expect(streetLine("Apt 5 Sample Vista, Sample Drive, Sampleville VIC 3000")).toBe("Apt 5 Sample Vista, Sample Drive");
    expect(streetLine("Unit 2 Sample Point, Sample Parade, Sampleville VIC 3000")).toBe("Unit 2 Sample Point, Sample Parade");
    expect(streetLine("Level 2 Sample Plaza, Sample Lane, Sampleville VIC 3000")).toBe("Level 2 Sample Plaza, Sample Lane");
    expect(streetLine("Shop 3 Sample Plaza, Sample Lane, Sampleville VIC 3000")).toBe("Shop 3 Sample Plaza, Sample Lane");
    expect(streetLine("Unit 6 Sample Ridge, Sample Crescent, Sampleville VIC 3000")).toBe("Unit 6 Sample Ridge, Sample Crescent");
    // A unit word first, then a street in a form #234 didn't read: still a unit
    expect(streetLine("Unit 3 Sample Way Nth, Sample Road, Sampleville VIC 3000")).toBe("Unit 3 Sample Way Nth, Sample Road");
    expect(streetLine("Unit 3 Sample Court 12, Sample Road, Sampleville VIC 3000")).toBe("Unit 3 Sample Court 12, Sample Road");
    // A street #234 found isn't passed over when it can't name a building
    expect(streetLine("Unit 3, Sample Road, Lot 5 Sample Road, Sampleville VIC 3000")).toBe("Unit 3, Sample Road");
    expect(streetLine("Unit 3, Sample Street, 12 Sample Mall, Sampleville VIC 3000")).toBe("Unit 3, Sample Street");
    expect(streetLine("Unit 3, Wattle Grove, 100 Sample Street, Sampleville VIC 3000")).toBe("Unit 3, Wattle Grove");
    // A lot, house number or shop in a named complex, then the street:
    // the complex isn't taken for the street, so the street stays
    expect(streetLine("Lot 12 Sample Ridge, Sample Road, Sampleville VIC 3000")).toBe("Lot 12 Sample Ridge, Sample Road");
    expect(streetLine("Lot 7 Sample Vista, Sample Way, Sampleville VIC 3000")).toBe("Lot 7 Sample Vista, Sample Way");
    expect(streetLine("Lot 12 Sample Rise Est, Sample Road, Sampleville VIC 3000")).toBe("Lot 12 Sample Rise Est, Sample Road");
    expect(streetLine("#12 Sample Gardens, Sample Road, Sampleville VIC 3000")).toBe("#12 Sample Gardens, Sample Road");
    expect(streetLine("No. 12 Sample Gardens, Sample Road, Sampleville VIC 3000")).toBe("No. 12 Sample Gardens, Sample Road");
    expect(streetLine("100A-B Sample Heights, Sample Road, Sampleville VIC 3000")).toBe("100A-B Sample Heights, Sample Road");
    expect(streetLine("Shop 3 Sample Plaza (Upstairs), Sample Road, Sampleville VIC 3000")).toBe("Shop 3 Sample Plaza (Upstairs), Sample Road");
    expect(streetLine("Shop 3 Sample Way Nth, Sample Walk, Sampleville VIC 3000")).toBe("Shop 3 Sample Way Nth, Sample Walk");
    // A number after a street type that also names a block may be a building in a complex
    expect(streetLine("Sample Court 3, Sample Road, Sampleville VIC 3000")).toBe("Sample Court 3, Sample Road");
    expect(streetLine("Sample Pl 2, Sample Rd, Sampleville VIC 3000")).toBe("Sample Pl 2, Sample Rd");
    // A rural mail box is part of the residential address, so it stays
    expect(streetLine("RMB 1234, Sample Road, Sampleville VIC 3000")).toBe("RMB 1234, Sample Road");
    expect(streetLine("RSD 12, Sample Road, Sampleville VIC 3000")).toBe("RSD 12, Sample Road");
    // An unnumbered first part that isn't a building, before a numbered street
    expect(streetLine("Sample Road, 100 Sample Street, Sampleville VIC 3000")).toBe("Sample Road");
    expect(streetLine("Broadway, 100 Sample Street, Sampleville NSW 2000")).toBe("Broadway");
  });

  it("rejects a location object with no address", () => {
    expect(() => locationField({ latitude: 1, longitude: 2 }, "full")).toThrow(TransformError);
    expect(() => locationField(null, "full")).toThrow(TransformError);
  });
});

describe("phoneAu", () => {
  it("normalises Australian numbers to E.164", () => {
    expect(phoneAu("+61411687336")).toBe("+61411687336");
    expect(phoneAu("0411687336")).toBe("+61411687336");
    expect(phoneAu("0411 687 336")).toBe("+61411687336");
    expect(phoneAu("+61 411 687 336")).toBe("+61411687336");
    expect(phoneAu("(03) 9123 4567")).toBe("+61391234567");
  });
  it("drops Australia's trunk 0 after +61, typed as (0) or not (#235)", () => {
    expect(phoneAu("+61 (0)412 345 678")).toBe("+61412345678");
    expect(phoneAu("+61 0412 345 678")).toBe("+61412345678");
    expect(phoneAu("+61(0)3 9123 4567")).toBe("+61391234567");
  });
  it("reads Australia's international dial-out prefixes as + (#235)", () => {
    expect(phoneAu("0011 44 20 7946 0000")).toBe("+442079460000");
    expect(phoneAu("0014 64 21 123 4567")).toBe("+64211234567");
    expect(phoneAu("0015-1-415-555-0100")).toBe("+14155550100");
    expect(phoneAu("0018 44 20 7946 0000")).toBe("+442079460000");
    expect(phoneAu("001944 20 7946 0000")).toBe("+442079460000");
  });
  it("reads a dial-out prefix only as written, not merged across a space (#235)", () => {
    expect(() => phoneAu("001 44 20 7946 0000")).toThrow(TransformError);
    expect(() => phoneAu("00 44 20 7946 0000")).toThrow(TransformError);
    expect(phoneAu("(0011) 44 20 7946 0000")).toBe("+442079460000");
  });
  it("reads a + typed before a dial-out prefix as the number after it (#238)", () => {
    expect(phoneAu("+0011 44 20 7946 0000")).toBe("+442079460000");
    expect(phoneAu("+0015 1 415 555 0100")).toBe("+14155550100");
    expect(phoneAu("+00 61 412 345 678")).toBe("+61412345678");
    expect(phoneAu("+0061 (0)412 345 678")).toBe("+61412345678");
  });
  it("reads a dial-out prefix after a + spaced, dashed or bracketed as typed (#238)", () => {
    expect(phoneAu("+ 0011 44 20 7946 0000")).toBe("+442079460000");
    expect(phoneAu("+-0011 44 20 7946 0000")).toBe("+442079460000");
    expect(phoneAu("+ 00 61 412 345 678")).toBe("+61412345678");
    expect(phoneAu("+(00) 61 412 345 678")).toBe("+61412345678");
    expect(phoneAu("+(00)(61) 412345678")).toBe("+61412345678");
    expect(() => phoneAu("+ 001 44 20 7946 0000")).toThrow(TransformError);
  });
  it("rejects any other number typed +0, as no country code starts with 0 (#238)", () => {
    expect(() => phoneAu("+0044 20 7946 0000")).toThrow(TransformError);
    expect(() => phoneAu("+0412 345 678")).toThrow(TransformError);
    expect(() => phoneAu("+(0)412 345 678")).toThrow(TransformError);
  });
  it("says what came before the 0: a + or a dial-out prefix (#238)", () => {
    expect(() => phoneAu("+0412 345 678")).toThrow(/after the \+/);
    expect(() => phoneAu("0011 0412 345 678")).toThrow(/after the dial-out prefix/);
    expect(() => phoneAu("0011 0412 345 678")).not.toThrow(/\+/);
  });
  it("reads 0061 as +61, spaced or not, trunk 0 or not (#235)", () => {
    expect(phoneAu("0061 412 345 678")).toBe("+61412345678");
    expect(phoneAu("0061412345678")).toBe("+61412345678");
    expect(phoneAu("00 61 (0)412 345 678")).toBe("+61412345678");
  });
  it("reads Australia's code typed in brackets (#235)", () => {
    expect(phoneAu("(+61) 412 345 678")).toBe("+61412345678");
    expect(phoneAu("(61) 0412 345 678")).toBe("+61412345678");
  });
  it("keeps a (0) that another country dials, as Italy does", () => {
    expect(phoneAu("+39 (0)6 1234 5678")).toBe("+390612345678");
  });
  it("keeps a well-formed non-AU international number as-is", () => {
    expect(phoneAu("+1 415 555 0100")).toBe("+14155550100");
  });
  it("rejects numbers it cannot make sense of", () => {
    expect(() => phoneAu("not a phone")).toThrow(TransformError);
    expect(() => phoneAu("12345")).toThrow(TransformError);
    expect(() => phoneAu("")).toThrow(TransformError);
  });
});

describe("mapEnum", () => {
  const table = { FullTime: "FullTime", PartTime: "PartTime", Casual: "Casual", LabourHire: "LabourHire" };
  it("maps known values", () => {
    expect(mapEnum("Casual", table)).toBe("Casual");
  });
  it("throws listing the allowed inputs on an unknown value", () => {
    expect(() => mapEnum("Contractor", table)).toThrow(/FullTime.*PartTime.*Casual.*LabourHire/s);
  });
});

describe("yesNo", () => {
  it("reads Yes/No from a dropdown or a plain string", () => {
    expect(yesNo([{ id: 0, value: "Yes" }])).toBe(true);
    expect(yesNo([{ id: 1, value: "No" }])).toBe(false);
    expect(yesNo("Yes")).toBe(true);
    expect(yesNo("No")).toBe(false);
  });
  it("rejects anything else", () => {
    expect(() => yesNo("maybe")).toThrow(TransformError);
    expect(() => yesNo([])).toThrow(TransformError);
  });
});

describe("decimalNumber", () => {
  it("accepts a number or a numeric string, keeping the numeric type", () => {
    expect(decimalNumber(38)).toBe(38);
    expect(decimalNumber("38")).toBe(38);
    expect(decimalNumber(" 7.6 ")).toBe(7.6);
    expect(decimalNumber(0)).toBe(0);
  });
  it("rejects non-numbers and negatives", () => {
    expect(() => decimalNumber("full-time")).toThrow(TransformError);
    expect(() => decimalNumber("")).toThrow(TransformError);
    expect(() => decimalNumber(-1)).toThrow(TransformError);
    expect(() => decimalNumber(null)).toThrow(TransformError);
  });
});
