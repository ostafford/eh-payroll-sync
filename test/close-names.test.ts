/** Close names (#311): who might be the same person under another name. Everyone here is made up. */
import { describe, it, expect } from "vitest";
import { closeMatch, type NamedPerson } from "../scripts/lib/close-names.js";

const p = (firstName: string, surname: string, mobile: string | null = null, preferredName?: string): NamedPerson => ({
  firstName,
  surname,
  mobile,
  ...(preferredName ? { preferredName } : {}),
});

describe("closeMatch", () => {
  it.each([
    ["a nickname", p("Bill", "Turner"), p("William", "Turner")],
    ["two nicknames of one name", p("Liz", "Turner"), p("Beth", "Turner")],
    ["a shortened name", p("Sam", "Okafor"), p("Samantha", "Okafor")],
    ["a middle name on one side", p("Mary", "Nolan"), p("Mary Anne", "Nolan")],
    ["a one-letter typo", p("Brandon", "Nolan"), p("Brendon", "Nolan")],
    ["accents and apostrophes", p("Zoë", "O'Neil"), p("Zoe", "ONeil")],
    ["a surname joined to a married one", p("Mia", "Chen"), p("Mia", "Chen-Wong")],
    ["a surname one letter out", p("Mia", "Macdonald"), p("Mia", "McDonald")],
    ["first name and surname swapped", p("Nguyen", "Linh"), p("Linh", "Nguyen")],
    ["EH's preferred name", p("Kit", "Arden"), p("Rosalind", "Arden", null, "Kit")],
  ])("suggests %s", (_what, ct, eh) => {
    expect(closeMatch(ct, eh)).toBe("closeName");
  });

  it.each([
    ["+61 400 000 001", "0400 000 001"],
    ["0400000001", "61400000001"],
  ])("suggests the same first name and mobile with another surname, however the mobile is written (%s, %s)", (a, b) => {
    expect(closeMatch(p("Ruby", "Kelly", a), p("Ruby", "Marsh", b))).toBe("sameMobile");
    expect(closeMatch(p("Rob", "Kelly", a), p("Robert", "Marsh", b))).toBe("sameMobile");
  });

  it.each([
    ["the same first name alone", p("Ruby", "Kelly", "0400 000 001"), p("Ruby", "Marsh", "0400 000 002")],
    ["the same surname alone", p("Ruby", "Kelly"), p("Theo", "Kelly")],
    ["a mobile shared by two different first names", p("Ruby", "Kelly", "0400 000 001"), p("Theo", "Marsh", "0400 000 001")],
    ["a mobile too short to be one", p("Ruby", "Kelly", "000"), p("Ruby", "Marsh", "000")],
    ["blank names", p("", ""), p("", "")],
    ["a blank surname", p("Ruby", ""), p("Ruby", "")],
    ["a surname sharing only a 'van'", p("Ruby", "van Dyke"), p("Ruby", "van Houten")],
  ])("doesn't suggest %s", (_what, ct, eh) => {
    expect(closeMatch(ct, eh)).toBeNull();
  });
});
