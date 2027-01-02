import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compareMigrations, tryOnRows } from "../../scripts/lib/migration-check.js";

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

describe("on a database that already holds rows", () => {
  const made = { "0001_a.sql": "CREATE TABLE person (id INTEGER PRIMARY KEY, eh TEXT);" };
  const rows = ["INSERT INTO person VALUES (1, 'x'), (2, 'x');"];
  const after = (sql: string) => tryOnRows(made, { ...made, "0002_b.sql": sql }, rows);

  it("accepts a change that leaves them as they were", () => {
    expect(after("ALTER TABLE person ADD COLUMN note TEXT; CREATE TABLE extra (id INTEGER);")).toEqual([]);
  });

  it.each([
    ["removes them", "DELETE FROM person;", /person/],
    ["changes them", "UPDATE person SET eh = NULL;", /person/],
    ["drops their table", "DROP TABLE person;", /person/],
    ["can't be applied to them", "CREATE UNIQUE INDEX one ON person (eh);", /0002_b\.sql/],
  ])("refuses one that %s", (_what, sql, problem) => {
    expect(after(sql)).toEqual([expect.stringMatching(problem)]);
  });

  it("says when a table has no made-up rows to try", () => {
    expect(tryOnRows(made, made, [])).toEqual([expect.stringMatching(/person has no rows in test\/fixtures\/database-rows\.sql/)]);
  });
});

it("has made-up rows for every table the sync has today", () => {
  const today = Object.fromEntries(readdirSync("migrations").filter((n) => n.endsWith(".sql")).map((n) => [n, readFileSync(`migrations/${n}`, "utf8")]));
  expect(tryOnRows(today, today, [readFileSync("test/fixtures/database-rows.sql", "utf8")])).toEqual([]);
});
