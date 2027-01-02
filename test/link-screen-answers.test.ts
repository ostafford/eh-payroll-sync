/** The link list's screen: asking about people not found, and two people matched to one EH record (#311). Everyone here is made up. */
import { describe, it, expect } from "vitest";
import type { LinkAnswer } from "../scripts/lib/link-answers.js";
import type { LinkCtUser, LinkEhEmployee, LinkList, LinkRow } from "../scripts/lib/link-list.js";
import { createLinkScreen, type LinkScreenOptions } from "../scripts/lib/link-screen.js";

const users: LinkCtUser[] = [
  { ctUserId: 1, firstName: "Jack", lastName: "Mitchell", email: "jack@example.com", payrollId: "1", mobile: "0499999999" },
  { ctUserId: 2, firstName: "Jac", lastName: "Mitchell", email: "jac@example.com", payrollId: "2", mobile: "0499999999" },
  { ctUserId: 3, firstName: "Omar", lastName: "Haddad", email: "omar@example.com", payrollId: "3" },
];
const employees: LinkEhEmployee[] = [
  { id: "51", firstName: "Jack", surname: "Mitchell", email: "jack@example.com", externalId: null, mobile: "0499 999 999" },
  { id: "52", firstName: "Jac", surname: "Mitchel", email: null, externalId: "E-9" },
];
const row = (over: Partial<LinkRow> & Pick<LinkRow, "ctUserId" | "kind">): LinkRow => ({ suggestion: null, candidates: [], pack: "notAssigned", ...over });
const rows: LinkRow[] = [
  row({ ctUserId: 1, kind: "matched", suggestion: "51" }),
  row({ ctUserId: 2, kind: "choice", newHireChoice: true, candidates: [{ ehEmployeeId: "51", reasons: ["sameMobile"] }] }),
  row({ ctUserId: 3, kind: "newHire", unasked: true, newHireChoice: true }),
];
const saved = (ctUserId: number): LinkRow => row({ ctUserId, kind: "onLinkList", suggestion: "51", candidates: [{ ehEmployeeId: "51", reasons: [] }] });
const screen = (over: LinkRow[] = rows, options: LinkScreenOptions = {}) => {
  const list: LinkList = { rows: over, ignoredEhCount: 0, ehOwners: new Map() };
  return createLinkScreen(list, { ct: new Map(users.map((u) => [u.ctUserId, u])), eh: new Map(employees.map((e) => [e.id, e])) }, options);
};
const press = (s: ReturnType<typeof screen>, ...keys: string[]) => {
  for (const k of keys) {
    const name = /^<(.+)>$/.exec(k)?.[1];
    s.press(name ? undefined : k, { name: name ?? k });
  }
  return s;
};
const frame = (s: ReturnType<typeof screen>, columns = 160, r = 40) => s.render({ columns, rows: r, color: false }).join("\n");
const ehOf = (s: ReturnType<typeof screen>) => s.decisions().map((d) => (d.onList ? d.ehEmployeeId : "off"));

describe("someone nobody in EH matches", () => {
  it("is to review, held until answered, and a new hire on Enter", () => {
    const s = press(screen(), "<down>");
    expect(s.undecided()).toEqual([2, 3]);
    expect(frame(s)).toMatch(/Omar Haddad .*not found in EH: new hire\?/);
    expect(frame(s)).toContain("Held on approval until you say");
    press(s, "<return>");
    expect(s.undecided()).toEqual([2]);
    expect(ehOf(s)[2]).toBeNull();
    expect(frame(press(s, "c"))).toMatch(/Will be created as new in Employment Hero when approved \(1\):\s+\|?\s*\|?\s+3 +Omar Haddad/);
  });

  it("isn't asked about when the field map leaves them out of the sync", () => {
    expect(screen(rows, { leftOut: new Set([3]) }).undecided()).toEqual([2]);
  });
});

it("never shows a mobile", () => {
  const s = press(screen(), "<tab>");
  for (const key of ["<up>", "<down>", "<down>", "c"]) expect(frame(press(s, key))).not.toMatch(/0?499 ?999 ?999/);
});

describe("two people matched to the same EH employee", () => {
  const clash = () => screen([saved(1), saved(2), rows[2]!]);

  it.each([60, 80, 160])("says so at once at %i columns, whichever row is selected", (columns) => {
    const text = frame(press(clash(), "<down>", "<down>"), columns).replace(/\s+/g, " ");
    expect(text).toContain("Rows 1 and 2 are matched to the same EH employee, Jack Mitchell (EH 51). Fix it before you save: x on the wrong one.");
  });

  it("can't be saved that way, and can once one is changed", () => {
    const s = press(clash(), "c");
    expect(frame(s)).not.toContain("Save these links?");
    expect(s.press("y", { name: "y" })).toBeNull();
    press(s, "<tab>", "<up>", "<up>", "<down>", "x");
    expect(frame(s)).not.toContain("matched to the same EH employee");
    expect(ehOf(s).slice(0, 2)).toEqual(["51", "off"]);
    expect(frame(press(s, "c"))).toContain("Save these links?");
  });

  it("is caught when undoing one answer brings the match back to someone else's record", () => {
    // Jack is taken off, Jac takes his record, then Jack is undone.
    const s = press(screen(), "<tab>", "<up>", "x", "<down>", "1", "<up>", "<up>", "<up>", "u");
    expect(ehOf(s).slice(0, 2)).toEqual(["51", "51"]);
    expect(frame(s)).toContain("Rows 1 and 2 are matched to the same EH employee");
    expect(frame(press(s, "c"))).not.toContain("Save these links?");
  });
});

describe("x on someone nobody in EH matches", () => {
  it("doesn't release them to be created: they're still held until marked new", () => {
    const s = press(screen(), "<down>", "x");
    expect(s.undecided()).toEqual([2, 3]);
    expect(s.answers()).toEqual([]);
  });

  it("takes off a link made by search, and asks again", () => {
    const s = press(screen(), "<down>", "/", ..."mitchel", "<return>");
    expect(ehOf(s)[2]).not.toBe("off");
    press(s, "<escape>", "<tab>", "<down>", "<down>", "x");
    expect(s.undecided()).toContain(3);
  });
});

describe("a link with details picked, then given up", () => {
  const details: LinkScreenOptions = { details: () => [{ unit: "bank", label: "Bank account", fields: ["Bank account"] }], checks: () => ({ agree: [], differs: [] }) };

  it("is no answer once undone, never a 'don't link' nobody gave", () => {
    const s = press(screen(rows, details), "<down>", "/", ..."mitchel", "<return>");
    press(s, "<down>", "<down>", "<down>", "<down>", "<return>", "<escape>");
    expect(s.answers()).toMatchObject([{ ctUserId: 2, answer: "link", useConnecteam: ["bank"] }]);
    press(s, "<up>", "u");
    expect(s.undecided()).toContain(2);
    expect(s.answers()).toEqual([]);
  });
});

describe("answers put back on the next run", () => {
  const all: LinkAnswer[] = [
    { ctUserId: 2, answer: "link", ehEmployeeId: "51", externalIdToReplace: null, useConnecteam: null },
    { ctUserId: 3, answer: "new_hire", ehEmployeeId: null, externalIdToReplace: null, useConnecteam: null },
  ];

  it("brings back the same decisions, a moved match included", () => {
    const s = screen(rows, { answers: all });
    expect(ehOf(s)).toEqual(["off", "51", null]);
    expect(s.undecided()).toEqual([1]);
    expect(s.answers()).toEqual(all);
    expect(frame(s)).not.toContain("matched to the same EH employee");
  });

  it("brings back a replace only while EH still holds the External ID the admin saw, and the picks", () => {
    const options = (externalIdToReplace: string): LinkScreenOptions => ({
      checks: () => ({ agree: ["email"], differs: [] }),
      details: () => [{ unit: "bank", label: "Bank account", fields: ["Bank account"] }],
      answers: [{ ctUserId: 2, answer: "link", ehEmployeeId: "52", externalIdToReplace, useConnecteam: ["bank"] }],
    });
    const two = (o: LinkScreenOptions) => screen(rows, o).decisions()[1];
    expect(two(options("E-9"))).toEqual({ ctUserId: 2, onList: true, ehEmployeeId: "52", externalIdToReplace: "E-9", details: { useConnecteam: ["bank"] } });
    expect(two(options("E-8"))).not.toHaveProperty("externalIdToReplace");
    expect(two(options(""))).not.toHaveProperty("externalIdToReplace");
  });
});
