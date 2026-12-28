// The checks on the Leave type mapping that need only the file, ported from the time off repo.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkLeaveTypesFile } from "../src/leave/leave-types.js";

const FIXTURE = readFileSync("test/fixtures/leave-types.json", "utf8");

type Json = Record<string, unknown>;

/** A pair that passes, with these fields changed. `undefined` leaves a field out. */
function pair(connecteam: Json = {}, eh: Json = {}, more: Json = {}) {
  return {
    connecteam: { policyTypeId: "type-1", name: "Annual", confirmedPolicyIds: [], ...connecteam },
    eh: { leaveCategoryId: 701, name: "Annual Leave", ...eh },
    ...more,
  };
}

function problems(...pairs: unknown[]): string[] {
  return checkLeaveTypesFile(JSON.stringify({ pairs })).problems;
}

describe("the leave type mapping file", () => {
  it("passes with one-to-one pairs", () => {
    expect(checkLeaveTypesFile(FIXTURE).problems).toEqual([]);
  });

  it("may leave out confirmedPolicyIds: the live check says what to confirm", () => {
    expect(problems(pair({ confirmedPolicyIds: undefined }))).toEqual([]);
  });

  it("is refused when it's missing", () => {
    expect(checkLeaveTypesFile(undefined).problems).toEqual([
      "clients/self/leave-types.json not found. Restore your backup, or run `npm install` and fill it in.",
    ]);
  });

  it("is refused when it isn't JSON", () => {
    expect(checkLeaveTypesFile("{ nope").problems).toEqual([
      expect.stringMatching(/^clients\/self\/leave-types\.json isn't valid JSON: /),
    ]);
  });

  it.each(["[]", "null", "{}", '{"pairs":{}}', '{"pairs":[]}'])("is refused as %s", (text) => {
    expect(checkLeaveTypesFile(text).problems).toEqual([
      'clients/self/leave-types.json has no pairs. Add at least one to "pairs".',
    ]);
  });

  it("is refused as the placeholder npm install copies in", () => {
    const example = readFileSync("clients/_example/leave-types.json", "utf8");
    expect(checkLeaveTypesFile(example).problems).toEqual([
      'Pair 1 ("Annual Leave" → "Annual Leave"): still has the example\'s ID. ' +
        "Replace it with a real one from `npm run leave:check`.",
      'Pair 1 ("Annual Leave" → "Annual Leave"): eh.leaveCategoryId must be a whole number over 0, without quotes.',
    ]);
  });

  it.each(["policyTypeId", "leaveCategoryId", "confirmedPolicyIds"])(
    "is refused while the example's %s is still there",
    (left) => {
      let text = readFileSync("clients/_example/leave-types.json", "utf8");
      if (left !== "policyTypeId") text = text.replace("example-annual-leave", "type-1");
      if (left !== "leaveCategoryId")
        text = text.replace('"leaveCategoryId": 0', '"leaveCategoryId": 701');
      if (left !== "confirmedPolicyIds")
        text = text.replace("example-policy-full-time", "policy-1");
      expect(checkLeaveTypesFile(text).problems).toHaveLength(1);
    },
  );

  it("refuses a Connecteam policy type used twice", () => {
    expect(problems(pair(), pair({ name: "Again" }, { leaveCategoryId: 702 }))).toEqual([
      'Pair 2 ("Again" → "Annual Leave"): uses the same Connecteam policy type as pair 1. ' +
        "Each can be used once: remove one pair.",
    ]);
  });

  it("refuses an EH leave category used twice, naming the first pair each time", () => {
    const found = problems(pair(), pair({ policyTypeId: "type-2" }), pair({ policyTypeId: "t-3" }));
    expect(found).toEqual([
      expect.stringMatching(/^Pair 2 .*same EH leave category as pair 1\. .*remove one pair\.$/),
      expect.stringMatching(/^Pair 3 .*same EH leave category as pair 1\. .*remove one pair\.$/),
    ]);
  });

  it.each([
    [
      "an ID in quotes",
      pair({}, { leaveCategoryId: "701" }),
      /eh\.leaveCategoryId must be a whole/,
    ],
    ["a part ID", pair({}, { leaveCategoryId: 70.1 }), /eh\.leaveCategoryId must be a whole/],
    ["no EH ID", pair({}, { leaveCategoryId: undefined }), /eh\.leaveCategoryId must be a whole/],
    ["a number for a policy type", pair({ policyTypeId: 5 }), /connecteam\.policyTypeId must be/],
    ["a blank policy type", pair({ policyTypeId: " " }), /connecteam\.policyTypeId must be/],
    ["no Connecteam name", pair({ name: undefined }), /connecteam\.name must be/],
    ["a blank EH name", pair({}, { name: "" }), /eh\.name must be/],
    [
      "one policy not in a list",
      pair({ confirmedPolicyIds: "p" }),
      /confirmedPolicyIds must be a list/,
    ],
    [
      "a mistyped field",
      pair({ confirmedPolicyId: ["p"] }),
      /connecteam\.confirmedPolicyId isn't a/,
    ],
    ["spaces around an ID", pair({ policyTypeId: "type-1 " }), /connecteam\.policyTypeId must be/],
    ["an extra field in a pair", pair({}, {}, { note: "x" }), /note isn't a field/],
  ])("refuses %s", (_, bad, expected) => {
    expect(problems(bad)).toEqual([expect.stringMatching(expected)]);
  });

  it("refuses a pair with a side missing, or that isn't a pair", () => {
    expect(problems({ connecteam: pair().connecteam }, 7)).toEqual([
      expect.stringMatching(/^Pair 1 .*eh must be/),
      expect.stringMatching(/^Pair 2: must be/),
    ]);
  });

  it("points out a mistyped pairs field", () => {
    expect(checkLeaveTypesFile('{"Pairs":[]}').problems).toEqual([
      expect.stringMatching(/Pairs isn't a field/),
      expect.stringMatching(/has no pairs/),
    ]);
  });

  it("refuses a mistyped field beside pairs", () => {
    const text = JSON.stringify({ pairs: [pair()], pair: [] });
    expect(checkLeaveTypesFile(text).problems).toEqual([
      expect.stringMatching(/pair isn't a field/),
    ]);
  });

  it("reports every problem at once", () => {
    const found = problems(pair({ name: "" }, { leaveCategoryId: 0 }), pair({ name: "Two" }));
    expect(found).toEqual([
      expect.stringMatching(/^Pair 1 .*connecteam\.name/),
      expect.stringMatching(/^Pair 1 .*eh\.leaveCategoryId/),
      expect.stringMatching(/^Pair 2 .*same Connecteam policy type as pair 1/),
    ]);
  });
});
