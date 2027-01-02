import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { latestNumber, parseReleaseNotes } from "../../scripts/lib/release-notes.js";
import { releasedNumbers } from "../../scripts/lib/release-tags.js";

const notes = (urgent = "no", notice = "Nothing looks different.") =>
  `# Release 3\n\nUrgent: ${urgent}\nWhat you'll notice: ${notice}\n\nLeave balances load faster.\n`;

describe("release notes", () => {
  it("give what the client will notice, and whether it's urgent", () => {
    expect(parseReleaseNotes(3, notes())).toEqual({ number: 3, urgent: false, notice: "Nothing looks different.", notes: "Leave balances load faster." });
    expect(parseReleaseNotes(3, notes("Yes")).urgent).toBe(true);
  });

  it.each([
    ["no urgent line", notes().replace(/Urgent.*\n/, ""), /one "Urgent:" line/],
    ["an unclear urgent line", notes("maybe"), /must be yes or no/],
    ["two urgent lines", `${notes()}Urgent: yes\n`, /one "Urgent:" line/],
    ["nothing to notice", notes("no", ""), /one "What you'll notice:" line/],
    ["another release's number", notes().replace("3", "4"), /must start with "# Release 3"/],
  ])("are refused with %s", (_what, text, message) => {
    expect(() => parseReleaseNotes(3, text)).toThrow(message);
  });

  it("are refused while any line of the template isn't filled in", () => {
    const template = readFileSync("release-notes/TEMPLATE.md", "utf8").replace("# Release <number>", "# Release 3");
    expect(() => parseReleaseNotes(3, template)).toThrow(/Urgent/);
    const allButNotes = template.replace(/Urgent: <.*>/, "Urgent: no").replace(/notice: <.*>/, "notice: Nothing.");
    expect(() => parseReleaseNotes(3, allButNotes)).toThrow(/still has a line from the template/);
  });

  it("set the release's number by the highest file, in number order", () => {
    expect(latestNumber(["TEMPLATE.md", "9.md", "10.md", "2.md"])).toBe(10);
    expect(latestNumber(["TEMPLATE.md"])).toBeNull();
  });
});

it("knows which releases are out from their tags, in number order", () => {
  expect(releasedNumbers("release-10\nrelease-9\nrelease-9-old\nv3\n")).toEqual([9, 10]);
});
