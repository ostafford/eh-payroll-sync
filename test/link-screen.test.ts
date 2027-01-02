import { describe, it, expect } from "vitest";
import type { LinkCtUser, LinkEhEmployee, LinkList, LinkRow } from "../scripts/lib/link-list.js";
import { createLinkScreen } from "../scripts/lib/link-screen.js";
import type { DifferingDetail } from "../scripts/lib/link-details.js";
import type { MatchKey } from "../src/sync/precheck.js";

// eslint-disable-next-line no-control-regex
const width = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "").length;

const ctUsers: LinkCtUser[] = [
  { ctUserId: 100, firstName: "Jack", lastName: "Mitchell", email: "jack@example.com", payrollId: "100" },
  { ctUserId: 101, firstName: "Mia", lastName: "Chen", email: "mia.chen@regional-operations.example.com.au", payrollId: "101" },
  { ctUserId: 102, firstName: "Omar", lastName: "Haddad", email: "omar@example.com", payrollId: "102" },
  { ctUserId: 103, firstName: "Ruby", lastName: "Kelly", email: "ruby@example.com", payrollId: "103" },
  { ctUserId: 104, firstName: "Theo", lastName: "Fraser", email: "theo@example.com", payrollId: "104" },
  { ctUserId: 105, firstName: "Ava", lastName: "Singh", email: "ava@example.com", payrollId: "105" },
  { ctUserId: 106, firstName: "Ivy", lastName: "Reid", email: "ivy@example.com", payrollId: "106" },
];
const ehEmployees: LinkEhEmployee[] = [
  { id: "40213", firstName: "Jack", surname: "Mitchell", email: "jack@example.com", externalId: null, status: "Active" },
  { id: "40377", firstName: "Mia", surname: "Chen-Wong", email: "mia.chen@regional-operations.example.com.au", externalId: null, status: "Active" },
  { id: "40400", firstName: "Omar", surname: "Haddad", email: "o.haddad@example.com", externalId: null, status: "Active" },
  { id: "40401", firstName: "Omar", surname: "Haddad", email: "omar.h@example.net", externalId: "E-77", status: "Terminated" },
  { id: "40500", firstName: "Ruby", surname: "Kelly", email: "ruby@example.com", externalId: null, status: "Active" },
  { id: "40600", firstName: "Ivy", surname: "Reid", email: "ivy@example.com", externalId: "999", status: "Active" },
];
const row = (over: Partial<LinkRow> & Pick<LinkRow, "ctUserId" | "kind">): LinkRow => ({
  suggestion: null,
  candidates: [],
  pack: "notAssigned",
  ...over,
});
/** One of each kind of row, numbered 1-7 in this order. */
const list: LinkList = {
  rows: [
    row({ ctUserId: 100, kind: "matched", suggestion: "40213" }),
    row({ ctUserId: 101, kind: "choice", candidates: [{ ehEmployeeId: "40377", reasons: ["nameDiffers"] }], pack: "readyForReview" }),
    row({
      ctUserId: 102,
      kind: "held",
      newHireChoice: true,
      candidates: [
        { ehEmployeeId: "40400", reasons: [] },
        { ehEmployeeId: "40401", reasons: ["terminated", "hasPayrollId"], payrollId: "E-77" },
      ],
      pack: "approvedNotSynced",
    }),
    row({ ctUserId: 103, kind: "onLinkList", suggestion: "40500", candidates: [{ ehEmployeeId: "40500", reasons: [] }] }),
    row({ ctUserId: 104, kind: "newHire" }),
    row({ ctUserId: 105, kind: "onLinkList", suggestion: null, pack: "inProgress" }),
    row({ ctUserId: 106, kind: "taken", candidates: [{ ehEmployeeId: "40600", reasons: ["linkedElsewhere"], linkedTo: 999 }] }),
  ],
  ignoredEhCount: 3,
  // EH 40600 belongs to Connecteam user 999, who isn't on the screen.
  ehOwners: new Map([["40600", 999]]),
};
const people = {
  ct: new Map(ctUsers.map((u) => [u.ctUserId, u])),
  eh: new Map(ehEmployees.map((e) => [e.id, e])),
};
const screen = () => createLinkScreen(list, people);
/** Presses each key in turn: a single character, or a key name in angle brackets ("<return>"). */
const press = (s: ReturnType<typeof screen>, ...keys: string[]) => {
  for (const k of keys) {
    const name = /^<(.+)>$/.exec(k)?.[1];
    s.press(name ? undefined : k, { name: name ?? k });
  }
  return s;
};
const plain = { columns: 160, rows: 30, color: false };
const frame = (s: ReturnType<typeof screen>, size = plain) => s.render(size).join("\n");
const decisionFor = (s: ReturnType<typeof screen>, ctUserId: number) => s.decisions().find((d) => d.ctUserId === ctUserId);

describe("link screen", () => {
  it("keeps what's proposed until the admin changes it: matches and earlier links on the Link list, everyone else off", () => {
    expect(screen().decisions()).toEqual([
      { ctUserId: 100, onList: true, ehEmployeeId: "40213" },
      { ctUserId: 101, onList: false },
      { ctUserId: 102, onList: false },
      { ctUserId: 103, onList: true, ehEmployeeId: "40500" },
      { ctUserId: 104, onList: false },
      { ctUserId: 105, onList: true, ehEmployeeId: null },
      { ctUserId: 106, onList: false },
    ]);
  });

  it("opens on the rows to review: Enter links the one suggestion and moves on to the next, where a number picks one of several", () => {
    const s = press(screen(), "<return>", "1");
    expect(decisionFor(s, 101)).toEqual({ ctUserId: 101, onList: true, ehEmployeeId: "40377" });
    expect(decisionFor(s, 102)).toEqual({ ctUserId: 102, onList: true, ehEmployeeId: "40400" });
  });

  it("offers a Held employee 'New hire, not this person' as the number after their candidates", () => {
    const s = press(screen(), "<down>", "3");
    expect(decisionFor(s, 102)).toEqual({ ctUserId: 102, onList: true, ehEmployeeId: null });
  });

  it("Tab shows everyone, keeping the selected row, and x takes a matched person off the Link list", () => {
    const s = press(screen(), "<tab>", "<up>", "x");
    expect(decisionFor(s, 100)).toEqual({ ctUserId: 100, onList: false });
  });

  it("u puts a row back the way it was", () => {
    const s = press(screen(), "<tab>", "<up>", "x", "u");
    expect(decisionFor(s, 100)).toEqual({ ctUserId: 100, onList: true, ehEmployeeId: "40213" });
  });

  it("c asks before saving: y saves, n goes back to the list, and Ctrl-C cancels", () => {
    const s = screen();
    expect(s.press("c", { name: "c" })).toBeNull();
    expect(s.press("n", { name: "n" })).toBeNull();
    expect(s.press("y", { name: "y" })).toBeNull();
    expect(s.press("c", { name: "c" })).toBeNull();
    expect(s.press("y", { name: "y" })).toBe("save");
    expect(screen().press(undefined, { name: "c", ctrl: true })).toBe("cancel");
  });

  it("/ searches all of EH by name or email as you type, and Enter links the chosen hit, for a new hire too", () => {
    const theo = (s: ReturnType<typeof screen>) => press(s, "<tab>", "<down>", "<down>", "<down>");
    expect(decisionFor(press(theo(screen()), "/", "o", "m", "a", "r", "<down>", "<return>"), 104)).toEqual({
      ctUserId: 104,
      onList: true,
      ehEmployeeId: "40401",
    });
    expect(decisionFor(press(theo(screen()), "/", "o", ".", "h", "a", "d", "<return>"), 104)).toEqual({
      ctUserId: 104,
      onList: true,
      ehEmployeeId: "40400",
    });
  });

  it("ranks search hits by the same name first, then anyone not linked to another row", () => {
    const ruby = () => press(screen(), "<tab>", "<down>", "<down>", "/", "e", "x");
    expect(decisionFor(press(ruby(), "<return>"), 103)).toEqual({ ctUserId: 103, onList: true, ehEmployeeId: "40500" });
    // Jack's record is linked to row 1, so it drops below Mia's.
    expect(decisionFor(press(ruby(), "<down>", "<return>"), 103)).toEqual({ ctUserId: 103, onList: true, ehEmployeeId: "40377" });
  });

  it("finds an EH employee who belongs to someone else in search, but won't link them", () => {
    const fromTheo = press(screen(), "<tab>", "<down>", "<down>", "<down>", "/", "i", "v", "y", "<return>", "<return>");
    expect(decisionFor(fromTheo, 104)).toEqual({ ctUserId: 104, onList: false });
    expect(frame(fromTheo)).toMatch(/Ivy Reid .*EH 40600 .*linked to someone else/);
    const fromIvy = press(screen(), "<down>", "<down>", "/", "i", "v", "y", "<return>");
    expect(decisionFor(fromIvy, 106)).toEqual({ ctUserId: 106, onList: false });
  });

  it("u on the row a link was moved to gives it back to the row it came from", () => {
    const s = press(screen(), "<tab>", "<down>", "<down>", "<down>", "/", "j", "a", "c", "k", "<return>", "<return>", "u");
    expect(decisionFor(s, 104)).toEqual({ ctUserId: 104, onList: false });
    expect(decisionFor(s, 100)).toEqual({ ctUserId: 100, onList: true, ehEmployeeId: "40213" });
    expect(frame(s)).not.toContain("match moved");
  });

  it("after a chain of moves, u never links one EH employee twice: the link stays where it went last", () => {
    const jack = ["/", "j", "a", "c", "k", "<return>", "<return>"];
    // Row 1's match moves to row 5, then on to row 6; then u on row 5.
    const s = press(screen(), "<tab>", "<down>", "<down>", "<down>", ...jack, "<down>", ...jack, "<up>", "u");
    expect(s.decisions().filter((d) => d.onList && d.ehEmployeeId === "40213")).toEqual([
      { ctUserId: 105, onList: true, ehEmployeeId: "40213" },
    ]);
    expect(decisionFor(s, 100)).toEqual({ ctUserId: 100, onList: false });
    expect(frame(s)).toMatch(/1 \[!\]\s+Jack Mitchell .*match moved to row 6/);
    expect(frame(s)).not.toContain("match moved to row 5");
  });

  it("after a chain of moves, u on the last row hands the link back one step", () => {
    const jack = ["/", "j", "a", "c", "k", "<return>", "<return>"];
    const s = press(screen(), "<tab>", "<down>", "<down>", "<down>", ...jack, "<down>", ...jack, "u");
    expect(s.decisions().filter((d) => d.onList && d.ehEmployeeId === "40213")).toEqual([
      { ctUserId: 104, onList: true, ehEmployeeId: "40213" },
    ]);
    expect(frame(s)).toMatch(/1 \[!\]\s+Jack Mitchell .*match moved to row 5/);
  });

  it("drops a pending move when the admin backs out with Esc, so the next Enter asks again", () => {
    const s = press(screen(), "<tab>", "<down>", "<down>", "<down>", "/", "j", "a", "c", "k", "<return>");
    expect(frame(s)).toContain("Enter again to move it here");
    press(s, "<escape>");
    expect(frame(s)).not.toContain("Enter again to move it here");
    press(s, "/", "j", "a", "c", "k", "<return>");
    expect(decisionFor(s, 100)).toEqual({ ctUserId: 100, onList: true, ehEmployeeId: "40213" });
    expect(decisionFor(s, 104)).toEqual({ ctUserId: 104, onList: false });
  });

  it("moves an EH employee linked to another row only on a second Enter, taking the link off that row", () => {
    const s = press(screen(), "<tab>", "<down>", "<down>", "<down>", "/", "j", "a", "c", "k", "<return>");
    expect(decisionFor(s, 104)).toEqual({ ctUserId: 104, onList: false });
    expect(decisionFor(s, 100)).toEqual({ ctUserId: 100, onList: true, ehEmployeeId: "40213" });
    press(s, "<return>");
    expect(decisionFor(s, 104)).toEqual({ ctUserId: 104, onList: true, ehEmployeeId: "40213" });
    expect(decisionFor(s, 100)).toEqual({ ctUserId: 100, onList: false });
  });

  it("PgDn and PgUp move ten rows at a time, stopping at either end", () => {
    const many = Array.from({ length: 30 }, (_, k) => row({ ctUserId: 1000 + k, kind: "newHire" }));
    const s = press(createLinkScreen({ rows: many, ignoredEhCount: 0, ehOwners: new Map() }, people), "<tab>", "<pagedown>");
    const selected = () => /Row (\d+)/.exec(frame(s))?.[1];
    expect(selected()).toBe("11");
    expect((press(s, "<pageup>"), selected())).toBe("1");
    expect((press(s, "<pagedown>", "<pagedown>", "<pagedown>", "<pagedown>"), selected())).toBe("30");
  });

  describe("a link saved on an earlier run that no longer checks out", () => {
    const stale = () =>
      createLinkScreen(
        {
          rows: [
            // Saved to EH 40600, which now belongs to Connecteam user 999 (and was terminated).
            row({ ctUserId: 106, kind: "onLinkList", suggestion: "40600", candidates: [{ ehEmployeeId: "40600", reasons: ["terminated", "linkedElsewhere"], linkedTo: 999 }] }),
            // Saved to EH 40401, since terminated in EH: still possible.
            row({ ctUserId: 102, kind: "onLinkList", suggestion: "40401", candidates: [{ ehEmployeeId: "40401", reasons: ["terminated", "hasPayrollId"], payrollId: "E-77" }] }),
            row({ ctUserId: 101, kind: "choice", candidates: [{ ehEmployeeId: "40377", reasons: ["nameDiffers"] }] }),
          ],
          ignoredEhCount: 0,
          ehOwners: new Map([["40600", 999]]),
        },
        people,
      );

    it("comes off the Link list when it can no longer be made, and says so", () => {
      const s = stale();
      expect(decisionFor(s, 106)).toEqual({ ctUserId: 106, onList: false });
      // Only what stops the link: being terminated alone wouldn't.
      expect(frame(s)).toMatch(/1 \[!\]\s+Ivy Reid .*saved link will be removed: linked to someone else$/m);
    });

    it("stays when it's still possible, and the save check counts it as kept, not left unlinked", () => {
      const s = stale();
      expect(decisionFor(s, 102)).toEqual({ ctUserId: 102, onList: true, ehEmployeeId: "40401" });
      const f = frame(press(s, "c"));
      expect(f).toMatch(/To link +1 /);
      expect(f).toMatch(/Not reviewed, kept as saved +1 /);
      expect(f).toMatch(/Not reviewed, left unlinked +2 +\(held on approval, not created\)/);
    });
  });

  describe("the frame", () => {
    it("tops the list with how many of the rows to review are done, and what the Link list will hold", () => {
      const s = screen();
      expect(frame(s)).toMatch(/Reviewed 0 of 3 .* 2 to link · 0 won't link · 2 new hires/);
      press(s, "<return>", "x");
      expect(frame(s)).toMatch(/Reviewed 2 of 3 .* 3 to link · 1 won't link · 2 new hires/);
    });

    it("lists the rows to review under fixed column headings, numbered as in the whole list, with why and where their pack is", () => {
      const out = frame(screen());
      expect(out).toMatch(/#\s+Connecteam user\s+Connecteam email\s+Employment Hero match\s+Pack\s+Status/);
      expect(out).toMatch(/> 2 \[!\]\s+Mia Chen\s+mia\.chen@regional-\S*…\s+→ Mia Chen-Wong \?\s+Ready for review\s+name differs/);
      expect(out).toMatch(/ {2}3 \[!\]\s+Omar Haddad\s+omar@example\.com\s+→ \(2 EH employees\)\s+Approved, not synced\s+held on approval: matches 2 EH employees/);
      expect(out).not.toContain("Jack Mitchell");
    });

    it("puts a row whose link moved to another row back in review, saying where it went", () => {
      const s = press(screen(), "<tab>", "<down>", "<down>", "<down>", "/", "j", "a", "c", "k", "<return>", "<return>", "<tab>");
      const out = frame(s);
      expect(out).toMatch(/Reviewed 0 of 4/);
      expect(out).toMatch(/1 \[!\]\s+Jack Mitchell .*match moved to row 5/);
    });

    it("shows the selected person in the bottom panel with each suggestion in full: email, EH status, Payroll ID", () => {
      expect(frame(screen())).toMatch(/Row 2 {2}Mia Chen {2}mia\.chen@regional-operations\.example\.com\.au\n.*Suggested\n\s+Mia Chen-Wong {2}mia\.chen@regional-operations\.example\.com\.au {2}EH 40377 {2}Active {2}\[!\] name differs/);
      const held = frame(press(screen(), "<down>"));
      expect(held).toMatch(/Row 3 {2}Omar Haddad {2}omar@example\.com/);
      expect(held).toMatch(/1\) Omar Haddad {2}o\.haddad@example\.com {2}EH 40400 {2}Active/);
      expect(held).toMatch(/2\) Omar Haddad {2}omar\.h@example\.net {2}EH 40401 {2}Terminated {2}Payroll ID E-77/);
      expect(held).toMatch(/3\) New hire, not this person/);
    });

    it("s sorts by pack, the most urgent first, keeping each row's number; s again goes back to number order", () => {
      const order = (s: ReturnType<typeof screen>) =>
        frame(s).split("\n").flatMap((l) => /^[ >] +(\d) /.exec(l)?.[1] ?? []).join("");
      const s = press(screen(), "<tab>", "s");
      expect(order(s)).toBe("3261457");
      expect(order(press(s, "s"))).toBe("1234567");
    });

    it("ends with a legend of only the keys that apply to the selected row", () => {
      const legend = (s: ReturnType<typeof screen>) => s.render(plain).at(-1);
      expect(legend(screen())).toBe("  ↑↓ move   Enter link   / search EH   x don't link   s sort by pack   Tab show everyone   c confirm");
      expect(legend(press(screen(), "<down>"))).toContain("1–3 link");
      const off = press(screen(), "x", "<up>");
      expect(legend(off)).not.toContain("Enter link");
      expect(legend(off)).toContain("u undo");
      expect(legend(press(screen(), "/"))).toBe("  ↑↓ choose   Enter link   Esc back");
      expect(legend(press(screen(), "c"))).toBe("  y save and continue   n back to the list");
    });

    it("marks a row whose match belongs to someone else as can't link, and won't link it", () => {
      const s = press(screen(), "<down>", "<down>");
      expect(frame(s)).toMatch(/> 7 \[x\]\s+Ivy Reid .*Can't link: already linked to someone else/);
      expect(s.render(plain).at(-1)).not.toMatch(/Enter link|1–\d link/);
      press(s, "<return>", "1");
      expect(decisionFor(s, 106)).toEqual({ ctUserId: 106, onList: false });
    });

    it.each([
      { columns: 60, rows: 14 },
      { columns: 200, rows: 60 },
    ])("fills a $columns×$rows terminal exactly, scrolling to the selected row and wrapping the panel, never cutting its emails", (size) => {
      for (const color of [false, true]) {
        const s = press(screen(), "<tab>", "<up>", "<down>");
        const lines = s.render({ ...size, color });
        expect(lines).toHaveLength(size.rows);
        for (const l of lines) expect(width(l)).toBeLessThanOrEqual(size.columns);
        expect(lines.join("")).toContain("mia.chen@regional-operations.example.com.au");
        press(s, "<down>", "<down>", "<down>", "<down>", "<down>");
        expect(s.render({ ...size, color }).some((l) => /^\S* +7 /.test(l.replace(/\u001b\[[0-9;]*m/g, "")))).toBe(true);
      }
    });

    it.each([false, true])("still fits a small terminal with the match named in the header, the selected row in sight (colour: %s) (#259)", (color) => {
      const s = press(createLinkScreen(list, people, { payrollIdFrom: { customFieldId: 77, name: "Old payroll number" } }), "<tab>", "<down>", "<down>", "<down>", "<down>", "<down>");
      const lines = s.render({ columns: 60, rows: 14, color }).map((l) => l.replace(/\u001b\[[0-9;]*m/g, ""));
      expect(lines).toHaveLength(14);
      for (const l of lines) expect(l.length).toBeLessThanOrEqual(60);
      expect(lines[1]).toContain('Matching on: "Old payroll number" → EH External ID');
      expect(lines.some((l) => /^\S* +7 /.test(l))).toBe(true);
    });

    it.each([
      [60, 'Matching on: "Employee number from the pr…" → EH External ID'],
      [80, 'Matching on: "Employee number from the previous payroll syste…" → EH External ID'],
    ])("shortens a long field name in the header, never what it's matched to, at %i columns (#259)", (columns, says) => {
      const s = createLinkScreen(list, people, { payrollIdFrom: { customFieldId: 77, name: "Employee number from the previous payroll system (legacy)" } });
      expect(s.render({ columns, rows: 24, color: false })[1]).toBe(says);
    });

    it("asks 'Save these links?' on c, counting what's left unreviewed", () => {
      const out = frame(press(screen(), "<return>", "c"));
      expect(out).toContain("Save these links?");
      expect(out).toMatch(/To link +3 /);
      expect(out).toMatch(/Not reviewed, left unlinked +2 /);
      const all = frame(press(screen(), "<return>", "x", "x", "c"));
      expect(all).toMatch(/To link +3 /);
      expect(all).toContain("Everything reviewed");
    });

    it("draws in the field check's colours and marks on a terminal, and in plain text with [ok] / [!] / [x] without colour", () => {
      const coloured = screen().render({ ...plain, color: true }).join("\n");
      expect(coloured).toContain("\u001b[35m");
      expect(coloured).toContain("⚠");
      const bare = frame(screen());
      expect(bare).not.toContain("\u001b");
      expect(bare).toMatch(/\[!\].*\n.*\[!\].*\n.*\[x\]/);
    });

    it.each([100, 160])("keeps each heading over its column and the view tabs in sight at %i columns", (columns) => {
      const lines = screen().render({ columns, rows: 24, color: false });
      const heading = lines.find((l) => l.includes("Pack"))!;
      const mia = lines.find((l) => l.includes("Mia Chen"))!;
      expect(heading.indexOf("Conn"), "Connecteam user").toBe(mia.indexOf("Mia"));
      expect(heading.lastIndexOf("Conn"), "Connecteam email").toBe(mia.indexOf("mia."));
      expect(heading.indexOf("Empl"), "Employment Hero match").toBe(mia.indexOf("Mia Chen-"));
      expect(heading.indexOf("Pack"), "Pack").toBe(mia.indexOf("Ready"));
      expect(lines.join("\n")).toContain("[To review (3)]  Everyone (7)");
    });
  });
});

describe("link screen on a re-run: To review, External ID and Details (#225)", () => {
  const cts: LinkCtUser[] = [
    { ctUserId: 200, firstName: "Avery", lastName: "Lin", email: "avery@example.com", payrollId: "200" },
    { ctUserId: 201, firstName: "Blake", lastName: "Okoro", email: "blake@example.com", payrollId: "201" },
    { ctUserId: 202, firstName: "Casey", lastName: "Duarte", email: "casey@example.com", payrollId: "202" },
    { ctUserId: 203, firstName: "Devon", lastName: "Marsh", email: "devon@example.com", payrollId: "203" },
    { ctUserId: 204, firstName: "Emery", lastName: "Novak", email: "emery@example.com", payrollId: "204" },
    { ctUserId: 205, firstName: "Finley", lastName: "Rowe", email: "finley@example.com", payrollId: "205" },
    { ctUserId: 206, firstName: "Harper", lastName: "Quinn", email: "harper@example.com", payrollId: "206" },
  ];
  const ehs: LinkEhEmployee[] = [
    { id: "300", firstName: "Avery", surname: "Lin", email: "avery@example.com", externalId: null, status: "Active" },
    { id: "301", firstName: "Blake", surname: "Okoro", email: "blake@example.com", externalId: "201", status: "Active" },
    { id: "302", firstName: "Casey", surname: "Duarte", email: "casey@example.com", externalId: null, status: "Active" },
    { id: "303", firstName: "Devon", surname: "Marsh", email: "devon@example.com", externalId: null, status: "Active" },
    { id: "304", firstName: "Emery", surname: "Novak", email: "emery@example.com", externalId: null, status: "Terminated" },
    { id: "305", firstName: "Finley", surname: "Rowe", email: "finley@example.com", externalId: null, status: "Active" },
    { id: "306", firstName: "Harper", surname: "Quinn", email: "harper@example.com", externalId: "306", status: "Active" },
  ];
  const postcode: DifferingDetail = { unit: "residentialAddress", label: "Residential address", fields: ["Postcode"] };
  const phone: DifferingDetail = { unit: "mobilePhone", label: "Mobile phone", fields: ["Mobile phone"] };
  const differ: Record<string, DifferingDetail[]> = { "200:300": [postcode, phone], "201:301": [postcode], "202:302": [phone] };
  const details = (ctUserId: number, ehEmployeeId: string) => differ[`${ctUserId}:${ehEmployeeId}`] ?? [];
  const saved = (ctUserId: number, eh: string, hasBaseline: boolean, over: Partial<LinkRow> = {}) =>
    row({ ctUserId, kind: "onLinkList", suggestion: eh, candidates: [{ ehEmployeeId: eh, reasons: [] }], saved: { hasBaseline, confirmedAt: CONFIRMED }, ...over });
  const CONFIRMED = Date.UTC(2026, 10, 10, 12);
  /** Rows 1-7, in this order. */
  const rerun: LinkList = {
    rows: [
      saved(200, "300", false),
      saved(201, "301", true),
      row({ ctUserId: 202, kind: "matched", suggestion: "302" }),
      row({ ctUserId: 203, kind: "matched", suggestion: "303" }),
      saved(204, "304", true, { candidates: [{ ehEmployeeId: "304", reasons: ["terminated"] }] }),
      saved(205, "305", true, { wouldBlock: "payroll-id-elsewhere" }),
      saved(206, "306", true, { candidates: [{ ehEmployeeId: "306", reasons: ["hasPayrollId"], payrollId: "306" }], wouldBlock: "different-payroll-id" }),
    ],
    ignoredEhCount: 0,
    ehOwners: new Map(),
  };
  const rerunPeople = { ct: new Map(cts.map((u) => [u.ctUserId, u])), eh: new Map(ehs.map((e) => [e.id, e])) };
  const rerunScreen = () => createLinkScreen(rerun, rerunPeople, { details });
  /** The list's line for one person, in the frame. */
  const lineOf = (f: string, name: string) => f.split("\n").find((l) => l.includes(name)) ?? "";

  it("lists exactly who needs a decision: details differ with no choice made, a link that would block, an External ID that doesn't match", () => {
    const f = frame(rerunScreen());
    expect(f).toContain("[To review (4)]");
    for (const name of ["Avery Lin", "Casey Duarte", "Finley Rowe", "Harper Quinn"]) expect(lineOf(f, name)).not.toBe("");
    // Blake's choices were made when his Baseline was taken; Devon has nothing to check; Emery's saved link goes through.
    for (const name of ["Blake Okoro", "Devon Marsh", "Emery Novak"]) expect(lineOf(f, name)).toBe("");
  });

  it("says in the Status column which reason applies", () => {
    const f = frame(rerunScreen());
    expect(lineOf(f, "Avery Lin")).toContain("2 details differ · all EH's kept");
    expect(lineOf(f, "Casey Duarte")).toContain("1 detail differs · all EH's kept");
    expect(lineOf(f, "Finley Rowe")).toContain("link will be blocked: Payroll ID on another EH employee");
    expect(lineOf(f, "Harper Quinn")).toContain("EH External ID doesn't match · link will be blocked");
  });

  it("e opens one Edit pop-up for the pair, with sections 1 EH External ID and 2 Details, and a ✓ where there's nothing to choose", () => {
    const f = frame(press(rerunScreen(), "e"));
    expect(f).toContain("Edit · Avery Lin");
    expect(f).toMatch(/1 {2}EH External ID/);
    expect(f).toMatch(/EH External ID +\(blank\)/);
    expect(f).toMatch(/Connecteam User ID +200/);
    expect(f).toContain("[ok] Blank in EH: it'll be set to their Connecteam User ID.");
    expect(f).toMatch(/2 {2}Details \(2 differ\)/);
    expect(f).toContain("Values aren't shown");
    expect(f).toContain("Residential address (Postcode)");
    expect(f).toContain("Mobile phone");
    expect(f).toMatch(/> \(x\) Keep EH's/);
    expect(f).toMatch(/\( \) Use Connecteam's/);
    // Devon (Everyone, row 4): nothing differs.
    expect(frame(press(rerunScreen(), "<tab>", "<down>", "<down>", "<down>", "e"))).toContain("[ok] All the same in both. Nothing to choose.");
  });

  it("names both IDs when EH's External ID doesn't match, and flags one that's their EH Employee ID", () => {
    // Harper is the last row to review; Enter on a linked row edits it.
    const f = frame(press(rerunScreen(), "<down>", "<down>", "<down>", "<return>"));
    expect(f).toContain("Edit · Harper Quinn");
    expect(f).toMatch(/EH External ID +306 +\[!\] this is their EH Employee ID/);
    expect(f).toMatch(/Connecteam User ID +206/);
    expect(f).toContain("[x] They don't match: the link will be blocked.");
  });

  it("Enter picks the option under the bar, and Esc or Backspace goes back with the picks kept", () => {
    const s = press(rerunScreen(), "e", "<down>", "<return>", "<escape>");
    expect(decisionFor(s, 200)).toEqual({ ctUserId: 200, onList: true, ehEmployeeId: "300", details: { useConnecteam: ["residentialAddress"] } });
    expect(lineOf(frame(s), "Avery Lin")).toContain("2 details differ · 1 from Connecteam");
    // Back in: the pick is still there, and Keep EH's puts it back.
    press(s, "e", "<down>", "<down>", "<down>", "<return>", "<up>", "<up>", "<up>", "<return>", "<backspace>");
    expect(decisionFor(s, 200)).toEqual({ ctUserId: 200, onList: true, ehEmployeeId: "300", details: { useConnecteam: ["mobilePhone"] } });
  });

  it("previews what the Link notice will say", () => {
    expect(frame(press(rerunScreen(), "e"))).toContain("Link notice will say: (just linked)");
    expect(frame(press(rerunScreen(), "e", "<down>", "<return>", "<down>", "<down>", "<return>"))).toContain(
      "Link notice will say: Sent from Connecteam: Residential address, Mobile phone",
    );
  });

  it("Enter links a row's one suggestion, then opens Edit only when that pair has something to choose", () => {
    const toPick: LinkList = {
      rows: [
        row({ ctUserId: 202, kind: "choice", candidates: [{ ehEmployeeId: "302", reasons: ["nameDiffers"] }] }),
        row({ ctUserId: 203, kind: "choice", candidates: [{ ehEmployeeId: "303", reasons: ["nameDiffers"] }] }),
      ],
      ignoredEhCount: 0,
      ehOwners: new Map(),
    };
    const s = press(createLinkScreen(toPick, rerunPeople, { details }), "<return>");
    expect(decisionFor(s, 202)).toEqual({ ctUserId: 202, onList: true, ehEmployeeId: "302" });
    expect(frame(s)).toContain("Edit · Casey Duarte");
    // Back on the list, the cursor has moved on to Devon: nothing differs, so no pop-up.
    press(s, "<escape>", "<return>");
    expect(decisionFor(s, 203)).toEqual({ ctUserId: 203, onList: true, ehEmployeeId: "303" });
    expect(frame(s)).not.toContain("Edit ·");
  });

  it("keeps a stored Baseline unless the admin picks in its Edit pop-up, after warning that changes since then are decided there", () => {
    // Blake (Everyone, row 2) was confirmed with a Baseline on 10 Nov 2026.
    const blake = () => press(rerunScreen(), "<tab>", "<down>", "e");
    expect(frame(blake())).toContain("changes since 10 Nov 2026 are decided here, not sent");
    expect(decisionFor(press(blake(), "<escape>"), 201)).toEqual({ ctUserId: 201, onList: true, ehEmployeeId: "301" });
    expect(decisionFor(press(blake(), "<return>", "<escape>"), 201)).toEqual({
      ctUserId: 201,
      onList: true,
      ehEmployeeId: "301",
      details: { useConnecteam: [] },
    });
  });

  it("asks 'Save these links?' in a pop-up counting what the save does: held people are counted, not blocking", () => {
    const f = frame(press(rerunScreen(), "c"));
    expect(f).toContain("Save these links?");
    expect(f).toMatch(/To link +7 /);
    expect(f).toMatch(/New hires +0 /);
    // Avery was saved before Baselines: re-saved with one.
    expect(f).toMatch(/Re-confirmed +1 /);
    // Finley's link would be blocked, Harper's External ID doesn't match.
    expect(f).toMatch(/Link will be blocked +2 /);
    expect(f).toMatch(/Sent from Connecteam at link +nothing /);
    expect(f).toMatch(/Kept as EH's +3 details /);
  });

  it("counts each detail sent from Connecteam, and goes back on Esc, Backspace or n", () => {
    const s = press(rerunScreen(), "e", "<down>", "<return>", "<escape>", "<down>", "e", "<down>", "<return>", "<escape>", "c");
    expect(frame(s)).toMatch(/Sent from Connecteam at link +Residential address, Mobile phone /);
    expect(frame(s)).toMatch(/Kept as EH's +1 detail /);
    for (const back of ["<escape>", "<backspace>", "n"]) {
      expect(frame(press(rerunScreen(), "c", back))).not.toContain("Save these links?");
    }
    expect(press(rerunScreen(), "c").press("y", { name: "y" })).toBe("save");
  });

  it("shows the selected pair's EH External ID and Details as two status lines in its panel, with Enter / e to edit", () => {
    const avery = frame(rerunScreen());
    expect(avery).toMatch(/EH External ID +blank in EH, will be set/);
    expect(avery).toMatch(/Details +2 differ · all EH's kept/);
    expect(avery).toContain("Enter / e edit");
    const harper = frame(press(rerunScreen(), "<down>", "<down>", "<down>"));
    expect(harper).toMatch(/EH External ID +doesn't match · link will be blocked/);
    expect(harper).toMatch(/Details +all the same/);
  });

  it("scrolls a pop-up taller than the terminal inside itself, keeping the bar in view", () => {
    const many = Array.from({ length: 12 }, (_, k): DifferingDetail => ({ unit: `u${k + 1}`, label: `Detail ${k + 1}`, fields: [`Detail ${k + 1}`] }));
    const one: LinkList = { rows: [row({ ctUserId: 203, kind: "matched", suggestion: "303" })], ignoredEhCount: 0, ehOwners: new Map() };
    const s = press(createLinkScreen(one, rerunPeople, { details: () => many }), "<tab>", "e");
    const top = frame(s);
    expect(top.split("\n").length).toBeLessThanOrEqual(30);
    expect(top).toContain("Detail 1");
    expect(top).not.toContain("Detail 12");
    expect(top).toMatch(/↓ \d+ more/);
    // Down to the last option: Detail 12's Use Connecteam's.
    press(s, ...Array.from({ length: 23 }, () => "<down>"));
    const bottom = frame(s);
    expect(bottom).toContain("Detail 12");
    expect(bottom).toMatch(/> \( \) Use Connecteam's/);
    expect(bottom).toMatch(/↑ \d+ more/);
    expect(bottom).toContain("Esc / Backspace");
  });

  it("draws the selected list row and pop-up option as a full-width bar: black on a light terminal, grey on a dark one or one that doesn't say", () => {
    const BLACK = "\u001b[1;97;40m";
    const GREY = "\u001b[1;97;100m";
    const colour = { columns: 160, rows: 30, color: true };
    const avery = (lines: string[]) => lines.find((l) => l.includes("Avery") && l.includes("▶")) ?? "";
    expect(avery(rerunScreen().render({ ...colour, background: "light" }))).toContain(BLACK);
    for (const size of [colour, { ...colour, background: "dark" as const }]) {
      const bar = avery(rerunScreen().render(size));
      expect(bar).toContain(GREY);
      expect(bar).not.toContain(BLACK);
    }
    const option = press(rerunScreen(), "e").render({ ...colour, background: "light" }).find((l) => l.includes("Keep EH's") && l.includes("▶")) ?? "";
    expect(option).toContain(BLACK);
  });
});

describe("link screen: Link and replace External ID (#226)", () => {
  const cts: LinkCtUser[] = [
    { ctUserId: 400, firstName: "Kai", lastName: "Moss", email: "kai@example.com", payrollId: "400" },
    { ctUserId: 401, firstName: "Lou", lastName: "Park", email: "lou@example.com", payrollId: "401" },
    { ctUserId: 402, firstName: "Max", lastName: "Hale", email: "max@example.com", payrollId: "402" },
  ];
  const ehs: LinkEhEmployee[] = [
    // Kai's EH External ID is EH's own Employee ID: the copied-the-wrong-ID case.
    { id: "500", firstName: "Kai", surname: "Moss", email: "kai@example.com", externalId: "500", status: "Active" },
    { id: "501", firstName: "Louise", surname: "Park", email: "l.park@example.net", externalId: "P-77", status: "Active" },
    { id: "502", firstName: "Max", surname: "Hale", email: "max@example.com", externalId: "P-88", status: "Active" },
    { id: "503", firstName: "Lou", surname: "Park", email: "lou.park@example.org", externalId: null, status: "Active" },
  ];
  const keys: Record<string, { agree: MatchKey[]; differs: MatchKey[] }> = {
    "400:500": { agree: ["email"], differs: [] },
    "401:501": { agree: [], differs: ["email", "nameDob"] },
    "402:502": { agree: ["email", "nameDob"], differs: [] },
  };
  const checks = (ctUserId: number, ehEmployeeId: string) => keys[`${ctUserId}:${ehEmployeeId}`] ?? { agree: [], differs: [] };
  const saved = (ctUserId: number, eh: string, externalIdToReplace?: string) =>
    row({
      ctUserId,
      kind: "onLinkList",
      suggestion: eh,
      candidates: [{ ehEmployeeId: eh, reasons: ["hasPayrollId"] }],
      saved: { hasBaseline: true, confirmedAt: Date.UTC(2026, 10, 10, 12), ...(externalIdToReplace ? { externalIdToReplace } : {}) },
    });
  /** Rows 1-3: Kai can be replaced, Lou can't, Max was saved with Replace. */
  const list: LinkList = { rows: [saved(400, "500"), saved(401, "501"), saved(402, "502", "P-88")], ignoredEhCount: 0, ehOwners: new Map() };
  const people = { ct: new Map(cts.map((u) => [u.ctUserId, u])), eh: new Map(ehs.map((e) => [e.id, e])) };
  const replaceScreen = () => createLinkScreen(list, people, { checks });
  const lineOf = (f: string, name: string) => f.split("\n").find((l) => l.includes(name)) ?? "";

  it("offers Keep EH's External ID / Replace it with the Connecteam User ID, naming both, when a check agrees", () => {
    const f = frame(press(replaceScreen(), "e"));
    expect(f).toContain("Edit · Kai Moss");
    expect(f).toMatch(/> \(x\) Keep EH's External ID \(500\)/);
    expect(f).toContain("Nothing changes in EH. The link is blocked, and an alert is posted.");
    expect(f).toMatch(/\( \) Replace it with the Connecteam User ID \(400\)/);
    expect(f).toContain("Overwritten at the link, only if EH still holds 500.");
  });

  it("asks before a replace, naming both values: y chooses it, n keeps EH's", () => {
    const asked = press(replaceScreen(), "e", "<down>", "<return>");
    expect(frame(asked)).toContain("Replace EH External ID 500 with Connecteam User ID 400?");
    expect(decisionFor(asked, 400)).toEqual({ ctUserId: 400, onList: true, ehEmployeeId: "500" });

    const yes = press(replaceScreen(), "e", "<down>", "<return>", "y", "<escape>");
    expect(decisionFor(yes, 400)).toEqual({ ctUserId: 400, onList: true, ehEmployeeId: "500", externalIdToReplace: "500" });
    expect(lineOf(frame(yes), "Kai Moss")).toContain("EH External ID will be replaced");
    expect(frame(yes)).toMatch(/EH External ID +will be replaced at the link/);

    const no = press(replaceScreen(), "e", "<down>", "<return>", "n", "<escape>");
    expect(decisionFor(no, 400)).toEqual({ ctUserId: 400, onList: true, ehEmployeeId: "500" });
  });

  it("explains a replace that can't be made, check by check with how to fix it, and leaves them held to start", () => {
    // Lou is row 2.
    const f = frame(press(replaceScreen(), "<down>", "e"));
    expect(f).toContain("Edit · Lou Park");
    expect(f).toContain("[x] They don't match, and it can't be replaced.");
    expect(f).toMatch(/\[x\] Email +different in Connecteam and EH/);
    expect(f).toMatch(/\[x\] TFN +not in both to compare/);
    expect(f).toMatch(/\[x\] Name \+ date of birth +different in Connecteam and EH/);
    expect(f).toContain("To fix: make one of these agree in Connecteam or EH");
    expect(f).toMatch(/> \(x\) Leave the link blocked/);
    expect(f).toMatch(/\( \) Don't link this person/);
    expect(f).toMatch(/\( \) Pick a different EH employee/);
    expect(decisionFor(press(replaceScreen(), "<down>", "e", "<escape>"), 401)).toEqual({ ctUserId: 401, onList: true, ehEmployeeId: "501" });
  });

  it("Don't link this person takes them off the Link list; Pick a different EH employee opens the row's search", () => {
    const off = press(replaceScreen(), "<down>", "e", "<down>", "<return>");
    expect(decisionFor(off, 401)).toEqual({ ctUserId: 401, onList: false });
    expect(frame(off)).not.toContain("Edit ·");

    const repick = press(replaceScreen(), "<down>", "e", "<down>", "<down>", "<return>");
    expect(frame(repick)).toContain("Search Employment Hero:");
    press(repick, "p", "a", "r", "k", "<return>");
    expect(decisionFor(repick, 401)).toEqual({ ctUserId: 401, onList: true, ehEmployeeId: "503" });
  });

  it("keeps a Replace saved on an earlier run while EH still holds what the admin saw, and counts replaces on Save", () => {
    const s = replaceScreen();
    expect(decisionFor(s, 402)).toEqual({ ctUserId: 402, onList: true, ehEmployeeId: "502", externalIdToReplace: "P-88" });
    press(s, "e", "<down>", "<return>", "y", "<escape>", "c");
    const f = frame(s);
    expect(f).toMatch(/EH External ID replaced +2 /);
    // Lou is still held: his can't be replaced.
    expect(f).toMatch(/Link will be blocked +1 /);
  });

  it("shows their EH Employee ID hint agreeing on a row already matched by Payroll ID", () => {
    const matched: LinkList = { ...list, rows: [row({ ctUserId: 402, kind: "alreadySynced", suggestion: "502", hintAgrees: true })] };
    expect(frame(press(createLinkScreen(matched, people, { checks }), "<tab>"))).toContain("[ok] EH Employee ID agrees");
  });

  it("leaves a saved Replace that will go through out of To review on a re-run", () => {
    // As buildLinkList gives it: EH's External ID differs from the Payroll ID.
    const done: LinkList = { ...list, rows: [{ ...saved(402, "502", "P-88"), wouldBlock: "different-payroll-id" }] };
    expect(frame(createLinkScreen(done, people, { checks }))).toContain("[To review (0)]");
  });

  it("drops a saved Replace once EH holds a different External ID from the one the admin saw", () => {
    const moved: LinkList = { ...list, rows: [saved(402, "502", "P-11")] };
    expect(decisionFor(createLinkScreen(moved, people, { checks }), 402)).toEqual({ ctUserId: 402, onList: true, ehEmployeeId: "502" });
  });

  it("opens Edit straight after a link whose External ID differs, and says so when their EH Employee ID hint agrees", () => {
    const fresh: LinkList = {
      rows: [row({ ctUserId: 400, kind: "choice", candidates: [{ ehEmployeeId: "500", reasons: ["hasPayrollId"], payrollId: "500" }] })],
      ignoredEhCount: 0,
      ehOwners: new Map(),
    };
    expect(frame(press(createLinkScreen(fresh, people, { checks }), "<return>"))).toContain("Edit · Kai Moss");
    const agreed: LinkList = { ...list, rows: [{ ...saved(400, "500"), hintAgrees: true }] };
    expect(frame(createLinkScreen(agreed, people, { checks }))).toContain("[ok] EH Employee ID agrees");
  });
});


describe("people left undecided, and people who will be created (#264)", () => {
  const user = (ctUserId: number, firstName: string, lastName: string): LinkCtUser => ({ ctUserId, firstName, lastName, email: `${firstName.toLowerCase()}@example.com`, payrollId: String(ctUserId) });
  /** `n` people nobody in EH matches. */
  const newHires = (n: number, name: (k: number) => [string, string] = (k) => ["New", `Person${k}`]) => {
    const users = Array.from({ length: n }, (_, k) => user(500 + k, ...name(k + 1)));
    return createLinkScreen(
      { rows: users.map((u) => row({ ctUserId: u.ctUserId, kind: "newHire" })), ignoredEhCount: 0, ehOwners: new Map() },
      { ct: new Map(users.map((u) => [u.ctUserId, u])), eh: new Map() },
    );
  };
  const again = (over: Partial<LinkRow> = {}) =>
    createLinkScreen({ ...list, rows: [row({ ctUserId: 101, kind: "choice", undecided: true, newHireChoice: true, candidates: [{ ehEmployeeId: "40377", reasons: ["nameDiffers"] }], ...over })] }, people);

  const dontLinked = (over: Pick<LinkRow, "kind"> & Partial<LinkRow>) =>
    createLinkScreen({ ...list, rows: [row({ ctUserId: 101, candidates: [{ ehEmployeeId: "40377", reasons: ["nameDiffers"] }], dontLink: true, ...over })] }, people);

  it("counts as undecided everyone flagged and not decided on, never a pair or a plain new hire", () => {
    expect(screen().undecided()).toEqual([101, 102, 106]);
    // Linked, and "don't link": both are decisions.
    expect(press(screen(), "<return>", "x").undecided()).toEqual([106]);
  });

  it("counts someone as undecided again once their decision is undone", () => {
    const s = press(screen(), "<return>");
    expect(s.undecided()).toEqual([102, 106]);
    press(s, "<up>", "u");
    expect(s.undecided()).toEqual([101, 102, 106]);
    expect(frame(press(s, "c"))).toMatch(/Not reviewed, left unlinked +3 /);
  });

  it("counts someone whose match was moved to another person as undecided", () => {
    // Mia (row 2) takes Jack's EH employee by search.
    const s = press(screen(), "/", ..."jack", "<return>", "<return>");
    expect(decisionFor(s, 101)).toEqual({ ctUserId: 101, onList: true, ehEmployeeId: "40213" });
    expect(s.undecided()).toEqual([100, 102, 106]);
  });

  it("keeps a saved pair left unreviewed as it was, and holds one whose saved link can't be made", () => {
    const s = createLinkScreen(
      {
        ...list,
        rows: [
          row({ ctUserId: 106, kind: "onLinkList", suggestion: "40600", candidates: [{ ehEmployeeId: "40600", reasons: ["linkedElsewhere"], linkedTo: 999 }] }),
          row({ ctUserId: 102, kind: "onLinkList", suggestion: "40401", candidates: [{ ehEmployeeId: "40401", reasons: ["hasPayrollId"], payrollId: "E-77" }] }),
        ],
      },
      people,
    );
    expect(s.undecided()).toEqual([106]);
  });

  it("lists them to review on a re-run, saying so, and takes a link or a new hire", () => {
    expect(frame(again())).toMatch(/Mia Chen .*left undecided: name differs/);
    expect(decisionFor(press(again(), "1"), 101)).toEqual({ ctUserId: 101, onList: true, ehEmployeeId: "40377" });
    const s = press(again(), "2");
    expect(decisionFor(s, 101)).toEqual({ ctUserId: 101, onList: true, ehEmployeeId: null });
    expect(s.undecided()).toEqual([]);
  });

  it("still asks about them when EH no longer has a match, and doesn't name them as created", () => {
    const s = again({ kind: "newHire", candidates: [] });
    expect(frame(s)).toMatch(/Reviewed 0 of 1 .* 0 new hires/);
    expect(frame(s)).toMatch(/Mia Chen .*left undecided: no match in EH/);
    expect(frame(s)).not.toContain("syncs as a new hire");
    expect(frame(press(s, "c"))).not.toContain("Will be created");
    press(s, "n", "<return>", "c");
    expect(frame(s)).toMatch(/Will be created as new in Employment Hero when approved \(1\):/);
  });

  it("names, before saving, everyone who will be created, and not the undecided or the linked", () => {
    const f = frame(press(screen(), "c"), { ...plain, rows: 60 });
    expect(f).toMatch(/Will be created as new in Employment Hero when approved \(2\):/);
    const named = f.slice(f.indexOf("Will be created"), f.indexOf("y save"));
    expect(named).toMatch(/5 +Theo Fraser/);
    expect(named).toMatch(/6 +Ava Singh/);
    expect(named).not.toMatch(/Jack|Mia|Omar|Ruby|Ivy/);
  });

  it("names apart those marked \"don't link\" who have a possible match: approval creates them unless the check finds them", () => {
    const s = press(screen(), "x");
    expect(s.dontLink()).toEqual([101]);
    const f = frame(press(s, "c"), { ...plain, rows: 60 });
    const named = f.slice(f.indexOf("Marked don't link"), f.indexOf("y save"));
    expect(named).toMatch(/Marked don't link, so also created unless the check on approval finds them in EH \(1\):/);
    expect(named).toMatch(/2 +Mia Chen/);
    expect(frame(press(screen(), "c"), { ...plain, rows: 60 })).not.toContain("Marked don't link");
  });

  it("keeps an earlier \"don't link\" as decided, and lets the admin undo it", () => {
    const s = dontLinked({ kind: "choice" });
    expect(frame(s)).toMatch(/Reviewed 1 of 1 .* 1 won't link/);
    expect([s.undecided(), s.dontLink()]).toEqual([[], [101]]);
    press(s, "u");
    expect([s.undecided(), s.dontLink()]).toEqual([[101], []]);
  });

  it("says why, once an earlier \"don't link\" on an exact match is undone", () => {
    const s = press(dontLinked({ kind: "choice", candidates: [{ ehEmployeeId: "40377", reasons: [] }] }), "u");
    expect(frame(s)).toMatch(/Mia Chen .*matched by email$/m);
  });

  it("shows someone the check then Held though marked \"don't link\" as needing a decision, without forgetting the choice", () => {
    const s = dontLinked({ kind: "held", newHireChoice: true });
    expect(frame(s)).toMatch(/Reviewed 0 of 1 /);
    expect(frame(s)).toMatch(/held on approval: matches EH 40377/);
    expect([s.undecided(), s.dontLink()]).toEqual([[], [101]]);
    expect(frame(press(s, "c"))).not.toContain("Everything reviewed");
  });

  it("leaves out someone the field map leaves out of the sync: they're never created", () => {
    const s = createLinkScreen(list, people, { leftOut: new Set([104]) });
    expect(frame(s)).toMatch(/· 1 new hire$/m);
    const f = frame(press(s, "c"), { ...plain, rows: 60 });
    expect(f).toMatch(/when approved \(1\):/);
    expect(f.slice(f.indexOf("Will be created"))).not.toContain("Theo");
  });

  it("goes back from the names to link one of them", () => {
    const s = press(newHires(2), "c", "n");
    expect(frame(s)).not.toContain("Save these links?");
  });

  it.each([
    [80, 24],
    [60, 16],
    [60, 10],
  ])("lets every name in a long list be read at %i x %i, by line and by page, with the keys always shown", (columns, rows) => {
    for (const key of ["<down>", "<pagedown>"]) {
      const s = press(newHires(70), "c");
      const size = { columns, rows, color: false };
      const seen = new Set<string>();
      for (let k = 0; k < 100; k++) {
        const f = s.render(size);
        expect(f.length).toBeLessThanOrEqual(rows);
        expect(f.join("\n")).toMatch(/y save/);
        for (const m of f.join("\n").matchAll(/New Person\d+/g)) seen.add(m[0]);
        press(s, key);
      }
      expect(seen.size).toBe(70);
      // And back to the counts at the top.
      for (let k = 0; k < 100; k++) press(s, key === "<down>" ? "<up>" : "<pageup>");
      expect(frame(s, size)).toMatch(/To link +0/);
    }
  });

  it("shows a long name in full at 60 columns", () => {
    const long = "Wolfeschlegelsteinhausenbergerdorff-Featherstonehaugh Montgomery";
    const f = frame(press(newHires(1, () => ["Maximiliana", long]), "c"), { columns: 60, rows: 40, color: false });
    const named = f.slice(f.indexOf("Will be created")).replace(/[|\n ]/g, "");
    expect(named).toContain(`Maximiliana${long}`.replace(/ /g, ""));
    expect(named).toContain("whenapproved(1):");
  });
});
