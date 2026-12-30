import { describe, it, expect } from "vitest";
import { digestMessages, type DigestEmployee } from "../src/status/digest.js";
import { deriveRosterEntry } from "../src/status/roster.js";

function employee(over: Partial<DigestEmployee>): DigestEmployee {
  return { ctUserId: 100, ehEmployeeId: "1", state: "waiting_on_employee", reasons: ["taxFileNumber"], ...over };
}

describe("digestMessages: the link list's count line (#156)", () => {
  const ready = employee({ ctUserId: 1, state: "ready", reasons: [] });
  const LINE = /on the link list (is|are) waiting for approval/;

  it("is left out when nobody on the link list is waiting", () => {
    expect(digestMessages([ready], 1, 0).join("\n")).not.toMatch(LINE);
    expect(digestMessages([ready], 1).join("\n")).not.toMatch(LINE);
  });

  it("follows the all-clear line, as a count with no names", () => {
    expect(digestMessages([ready], 1, 4)).toEqual([
      "✅ All 1 employee is Complete in Employment Hero - no follow-up needed.\n\n**🔗 4 people on the link list are waiting for approval in Connecteam**",
    ]);
  });

  it("sits with the other count lines when someone needs attention, and says 'person' for one", () => {
    const [msg] = digestMessages([ready, employee({ ctUserId: 2 })], 2, 1);
    expect(msg).toContain("**🔗 1 person on the link list is waiting for approval in Connecteam**\n✅ 1 complete in Employment Hero");
  });
});

describe("digestMessages: confirmed pairs waiting for the admin (#258)", () => {
  const ready = employee({ ctUserId: 1, state: "ready", reasons: [] });

  it("has one count line while pairs wait for linking to start, never saying they wait for approval", () => {
    const text = digestMessages([ready], 1, 0, { awaitingStart: 12, awaitingRelease: 0 }).join("\n");
    expect(text).toContain("**🔗 12 confirmed links are waiting for you to start linking** (re-run the link stage)");
    expect(text).not.toContain("approval");
  });

  it("says they wait for the release during the trial, and nothing once nobody waits", () => {
    expect(digestMessages([ready], 1, 0, { awaitingStart: 0, awaitingRelease: 1 }).join("\n")).toContain(
      "**🔗 1 confirmed link is waiting for you to release after the trial** (re-run the link stage)",
    );
    expect(digestMessages([ready], 1, 0, { awaitingStart: 0, awaitingRelease: 0 }).join("\n")).not.toContain("🔗");
  });
});

describe("digestMessages", () => {
  it("is a single all-clear line when everyone is ready", () => {
    const msgs = digestMessages([employee({ state: "ready", reasons: [] })], 1);
    expect(msgs).toEqual(["✅ All 1 employee is Complete in Employment Hero - no follow-up needed."]);
  });

  it("pluralises the all-clear line", () => {
    const msgs = digestMessages(
      [employee({ ctUserId: 1, state: "ready", reasons: [] }), employee({ ctUserId: 2, state: "ready", reasons: [] })],
      2,
    );
    expect(msgs).toEqual(["✅ All 2 employees are Complete in Employment Hero - no follow-up needed."]);
  });

  it("groups non-ready employees by state, in a fixed order, with names when known", () => {
    const employees: DigestEmployee[] = [
      employee({ ctUserId: 1, state: "ready", reasons: [] }),
      employee({ ctUserId: 2, state: "broken", reasons: ["retries exhausted"] }),
      employee({ ctUserId: 3, state: "waiting_on_admin", reasons: ["Pay Run Defaults are incomplete"], name: "Ada Lovelace" }),
      employee({ ctUserId: 4, state: "waiting_on_employee", reasons: ["taxFileNumber", "bsb"] }),
    ];
    const [msg] = digestMessages(employees, 4);
    expect(msg).toBe(
      [
        "📋 Employment Hero sync status: 3 of 4 employees need attention.",
        "",
        "**🟡 Waiting on employee (1):**",
        "• Connecteam user 4 — tax file number; bank details",
        "",
        "**🟠 Waiting on admin (1):**",
        "• **Ada Lovelace** (3) — Pay Run Defaults are incomplete",
        "",
        "**🔴 Broken (1):**",
        "• Connecteam user 2 — retries exhausted",
        "",
        "✅ 1 complete in Employment Hero",
      ].join("\n"),
    );
  });

  it("explains a dead-lettered employee in plain words, and keeps a collision's own reason", () => {
    const deadLetter = deriveRosterEntry({
      ctUserId: 5, ehEmployeeId: "1", failureCycleCount: 0, lastOutcome: "ok", latestOutcome: "dead_letter", latestDetail: "retries exhausted",
    });
    const collision = deriveRosterEntry({
      ctUserId: 6, ehEmployeeId: null, failureCycleCount: null, lastOutcome: null, latestOutcome: "collision",
      latestDetail: "collision: EH employee 555 already linked to Connecteam user 99999",
    });
    const msgs = digestMessages([{ ...deadLetter, name: "Jo Park" }, collision], 2);
    const lines = msgs.join("\n").split("\n");
    expect(lines).toContain(
      "• **Jo Park** (5) — sync failed repeatedly (not the employee's data): see the System alert, and once it's fixed, edit their profile in Connecteam to retry",
    );
    expect(lines).toContain("• Connecteam user 6 — collision: EH employee 555 already linked to Connecteam user 99999");
    for (const m of msgs) expect(m.length).toBeLessThanOrEqual(500);
  });

  it("counts people left out by choice on one line, never as needing attention", () => {
    const leftOut = (id: number) => employee({ ctUserId: id, state: "left_out", reasons: ["Employee Status: Volunteer"] });
    const [msg] = digestMessages([employee({ ctUserId: 1 }), leftOut(2), leftOut(3), leftOut(4)], 4);
    expect(msg).toMatch(/^📋 Employment Hero sync status: 1 of 4 employees need attention\./);
    expect(msg).not.toContain("Connecteam user 2");
    expect(msg!.split("\n").at(-1)).toBe("**⚪ Left out by choice: 3** (Employee Status: Volunteer)");
  });

  it("still gives the all-clear when everyone else is ready", () => {
    const msgs = digestMessages(
      [employee({ ctUserId: 1, state: "ready", reasons: [] }), employee({ ctUserId: 2, state: "left_out", reasons: ["Employee Status: Volunteer"] })],
      2,
    );
    expect(msgs).toEqual(["✅ All 1 employee is Complete in Employment Hero - no follow-up needed.\n\n**⚪ Left out by choice: 1** (Employee Status: Volunteer)"]);
  });

  it("names what an employee was asked to fix in plain words, keeping anything it doesn't recognise", () => {
    const [msg] = digestMessages([employee({ reasons: ["claimTaxFreeThreshold", "bankAccount1_BSB", "bankAccount1_AccountNumber", "mysteryField"] })], 1);
    expect(msg).toContain("— tax declaration; bank details; mysteryField");
  });

  it("never bolds the first line, which a phone's notification preview shows as typed", () => {
    const [msg] = digestMessages([employee({ ctUserId: 1 })], 1);
    expect(msg!.split("\n")[0]).not.toContain("**");
  });

  it("falls back to a generic reason line when reasons is empty", () => {
    const [msg] = digestMessages([employee({ reasons: [] })], 1);
    expect(msg).toContain("— see the audit log");
  });

  it("splits into multiple chunks, each within the Connecteam 500-char message clamp", () => {
    const many: DigestEmployee[] = Array.from({ length: 40 }, (_, i) =>
      employee({ ctUserId: 1000 + i, name: `Employee Number ${i}`, reasons: ["taxFileNumber looks invalid, please re-enter it"] }),
    );
    const msgs = digestMessages(many, 40);
    expect(msgs.length).toBeGreaterThan(1);
    for (const m of msgs) expect(m.length).toBeLessThanOrEqual(500);
    // every employee still appears exactly once across the chunks
    for (const e of many) {
      const hits = msgs.filter((m) => m.includes(String(e.ctUserId)));
      expect(hits.length).toBe(1);
    }
    expect(msgs[1]?.startsWith("(cont.) ")).toBe(true);
  });
});
