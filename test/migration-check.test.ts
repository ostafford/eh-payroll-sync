import { expect, it } from "vitest";
import { compareMigrations } from "../scripts/lib/migration-check.js";

const before = { "0001_a.sql": "A", "0002_b.sql": "B" };

it("finds the database changes an update would apply", () => {
  expect(compareMigrations(before, { ...before, "0003_c.sql": "C" })).toEqual({ added: ["0003_c.sql"], problems: [] });
  expect(compareMigrations(before, before)).toEqual({ added: [], problems: [] });
});

it.each([
  ["changed", { "0001_a.sql": "A", "0002_b.sql": "changed" }, /0002_b\.sql was changed/],
  ["removed", { "0002_b.sql": "B" }, /0001_a\.sql was removed/],
  ["placed before one clients already ran", { ...before, "0001_z.sql": "Z" }, /0001_z\.sql must come after 0002_b\.sql/],
])("refuses one that was %s", (_what, after, problem) => {
  expect(compareMigrations(before, after as unknown as Record<string, string>).problems).toEqual([expect.stringMatching(problem)]);
});
