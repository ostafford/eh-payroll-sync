import { describe, it, expect } from "vitest";
import { countIdField, idFieldCountsText, idFieldVerdict } from "../scripts/lib/id-field-check.js";

// EH employees: id is the EH Employee ID, externalId the EH External ID.
const eh = [
  { id: 40213, externalId: "17760356" },
  { id: 40214, externalId: "P-007 " },
  { id: 40215, externalId: "" },
  { id: 40216 },
];

describe("countIdField: the EH External ID data check (#228)", () => {
  it("counts filled values matching an External ID (as EH compares them) or an Employee ID", () => {
    expect(countIdField(["17760356", "p-007", "40215", "40216", "nope", undefined, "  "], eh)).toEqual({
      people: 7,
      filled: 5,
      externalIds: 2,
      employeeIds: 2,
    });
  });

  it("counts a value that is both an External ID and an Employee ID once, as an External ID", () => {
    expect(countIdField(["40213"], [{ id: 40213, externalId: "1" }, { id: 2, externalId: "40213" }])).toMatchObject({ externalIds: 1, employeeIds: 0 });
  });

  it("calls it by more than half of the filled values, else unclear", () => {
    expect(idFieldVerdict({ people: 9, filled: 5, externalIds: 3, employeeIds: 0 })).toBe("externalIds");
    expect(idFieldVerdict({ people: 9, filled: 5, externalIds: 0, employeeIds: 3 })).toBe("employeeIds");
    expect(idFieldVerdict({ people: 9, filled: 4, externalIds: 2, employeeIds: 2 })).toBe("unclear");
    expect(idFieldVerdict({ people: 9, filled: 0, externalIds: 0, employeeIds: 0 })).toBe("unclear");
  });

  it("says counts only, never a value", () => {
    expect(idFieldCountsText({ people: 12, filled: 10, externalIds: 7, employeeIds: 2 })).toBe(
      "10 of 12 Connecteam users have a value: 7 match an EH External ID, 2 an EH Employee ID, 1 neither.",
    );
    expect(idFieldCountsText({ people: 3, filled: 0, externalIds: 0, employeeIds: 0 })).toBe("None of the 3 Connecteam users has a value in it yet.");
  });
});
