/** Nobody is new until the admin says so, and close names are only suggested (#311). Everyone here is made up. */
import { describe, it, expect } from "vitest";
import { buildLinkList, type LinkCtUser, type LinkEhEmployee, type LinkListInput } from "../scripts/lib/link-list.js";

const ct = (ctUserId: number, firstName: string, lastName: string, email: string | null, mobile: string | null = null): LinkCtUser => ({
  ctUserId,
  firstName,
  lastName,
  email,
  payrollId: String(ctUserId),
  mobile,
});
const eh = (id: string, firstName: string, surname: string, email: string | null, mobile: string | null = null, over: Partial<LinkEhEmployee> = {}): LinkEhEmployee => ({
  id,
  firstName,
  surname,
  email,
  externalId: null,
  status: "Active",
  mobile,
  ...over,
});
const rowsOf = (over: Partial<LinkListInput>) =>
  buildLinkList({ ctUsers: [], ehEmployees: [], assignments: [], employeeMap: [], pendingLinks: [], heldCandidates: new Map(), ...over }).rows;

describe("close names on the link list", () => {
  it("suggests a nickname and a changed surname with the same mobile, and never proposes either as a link", () => {
    const rows = rowsOf({
      ctUsers: [ct(1, "Bill", "Turner", "bill@example.com"), ct(2, "Ruby", "Kelly", "ruby@example.com", "+61400000001")],
      ehEmployees: [eh("51", "William", "Turner", "w.turner@example.com"), eh("52", "Ruby", "Marsh", null, "0400 000 001")],
    });
    expect(rows).toEqual([
      expect.objectContaining({ kind: "choice", suggestion: null, newHireChoice: true, candidates: [{ ehEmployeeId: "51", reasons: ["closeName"] }] }),
      expect.objectContaining({ kind: "choice", suggestion: null, newHireChoice: true, candidates: [{ ehEmployeeId: "52", reasons: ["sameMobile"] }] }),
    ]);
  });

  it("still suggests the close name when the only email match is someone they share an email with", () => {
    const [bill] = rowsOf({
      ctUsers: [ct(1, "Bill", "Turner", "family@example.com")],
      ehEmployees: [eh("50", "Anna", "Turner", "family@example.com"), eh("51", "William", "Turner", null)],
    });
    expect(bill!.newHireChoice).toBe(true);
    expect(bill!.candidates).toEqual([
      { ehEmployeeId: "50", reasons: ["nameDiffers"] },
      { ehEmployeeId: "51", reasons: ["closeName"] },
    ]);
  });

  it("leaves an exact match proposed, whoever else has a close name", () => {
    const [sam] = rowsOf({
      ctUsers: [ct(1, "Sam", "Okafor", "sam@example.com")],
      ehEmployees: [eh("50", "Sam", "Okafor", "sam@example.com"), eh("51", "Samantha", "Okafor", "samantha@example.com")],
    });
    expect(sam).toMatchObject({ kind: "matched", suggestion: "50" });
  });

  it("gives two people with the same name both records to choose from, linking neither", () => {
    const rows = rowsOf({
      ctUsers: [ct(1, "Mia", "Chen", "mia1@example.com"), ct(2, "Mia", "Chen", "mia2@example.com")],
      ehEmployees: [eh("50", "Mia", "Chen", null), eh("51", "Mia", "Chen", null)],
    });
    for (const r of rows) {
      expect(r).toMatchObject({ kind: "choice", suggestion: null });
      expect(r.candidates.map((c) => c.ehEmployeeId)).toEqual(["50", "51"]);
    }
  });

  it("doesn't suggest a close name that already belongs to someone else", () => {
    const rows = rowsOf({
      ctUsers: [ct(1, "Bill", "Turner", "bill@example.com"), ct(9, "William", "Turner", "w@example.com")],
      ehEmployees: [eh("51", "William", "Turner", "w@example.com", null, { externalId: "9" })],
      employeeMap: [{ ctUserId: 9, ehEmployeeId: "51", lastOutcome: "ok" }],
    });
    expect(rows).toEqual([expect.objectContaining({ ctUserId: 1, kind: "newHire", candidates: [] })]);
  });

  it("offers at most 5, the same mobile first", () => {
    const [bill] = rowsOf({
      ctUsers: [ct(1, "Bill", "Turner", null, "0400000001")],
      ehEmployees: [...[1, 2, 3, 4, 5, 6].map((n) => eh(`6${n}`, "Will", "Turner", null)), eh("70", "William", "Marsh", null, "0400000001")],
    });
    expect(bill!.candidates).toHaveLength(5);
    expect(bill!.candidates[0]).toEqual({ ehEmployeeId: "70", reasons: ["sameMobile"] });
  });
});

describe("someone not found in EH", () => {
  const omar = ct(1, "Omar", "Haddad", "omar@example.com");

  it("is asked about until the Link list is done", () => {
    expect(rowsOf({ ctUsers: [omar] })).toEqual([expect.objectContaining({ kind: "newHire", unasked: true, newHireChoice: true })]);
  });

  it("is a new hire as before when they join after it's done", () => {
    const [row] = rowsOf({ ctUsers: [omar], listDone: true });
    expect(row).toMatchObject({ kind: "newHire" });
    expect(row).not.toHaveProperty("unasked");
  });

  it("is still asked about after it's done if they were left undecided then", () => {
    expect(rowsOf({ ctUsers: [omar], listDone: true, undecided: new Set([1]) })[0]).toMatchObject({ kind: "newHire", undecided: true, newHireChoice: true });
  });

  it("isn't asked about again once answered", () => {
    expect(rowsOf({ ctUsers: [omar], pendingLinks: [{ ctUserId: 1, ehEmployeeId: null }] })[0]).toMatchObject({ kind: "onLinkList", suggestion: null });
    expect(rowsOf({ ctUsers: [omar], dontLink: new Set([1]) })[0]).not.toHaveProperty("unasked");
  });
});
