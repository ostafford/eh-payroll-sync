import { describe, it, expect } from "vitest";
import { leaveMode } from "../src/leave/settings.js";

describe("LEAVE_SYNC, the leave switch (ADR-0017)", () => {
  it.each([undefined, "", "off", "true", "yes", "1", "preveiw"])("%j is off", (value) => {
    expect(leaveMode(value)).toBe("off");
  });

  it.each([
    ["preview", "preview"],
    ["on", "on"],
    [" On ", "on"],
    ["PREVIEW", "preview"],
  ])("%j is %s", (value, mode) => {
    expect(leaveMode(value)).toBe(mode);
  });
});
