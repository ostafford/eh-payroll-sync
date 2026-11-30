import { describe, it, expect } from "vitest";
import { clearLinkBlockedSql, linkChanges, MAX_STATEMENT_CHARS, pendingLinkSql } from "../scripts/lib/link-changes.js";
import { scriptBatches } from "../scripts/lib/remote-d1.js";
import { noticeKey } from "../src/sync/notices.js";

describe("linkChanges", () => {
  it("adds a link the admin chose for someone not yet on the Link list", () => {
    expect(linkChanges([], [{ ctUserId: 100, onList: true, ehEmployeeId: "40213" }])).toEqual({
      upsert: [{ ctUserId: 100, ehEmployeeId: "40213" }],
      remove: [],
      replaceChoiceOnly: [],
    });
  });

  it("writes nothing on a re-run where the admin changed nothing, a new hire included", () => {
    const existing = [
      { ctUserId: 100, ehEmployeeId: "40213" },
      { ctUserId: 101, ehEmployeeId: null },
    ];
    expect(
      linkChanges(existing, [
        { ctUserId: 100, onList: true, ehEmployeeId: "40213" },
        { ctUserId: 101, onList: true, ehEmployeeId: null },
        { ctUserId: 102, onList: false },
      ]),
    ).toEqual({ upsert: [], remove: [], replaceChoiceOnly: [] });
  });

  it("removes a row the admin took off the Link list, and leaves one for someone not on the screen", () => {
    const existing = [
      { ctUserId: 100, ehEmployeeId: "40213" },
      { ctUserId: 101, ehEmployeeId: null },
      { ctUserId: 200, ehEmployeeId: "50001" },
    ];
    expect(
      linkChanges(existing, [
        { ctUserId: 100, onList: false },
        { ctUserId: 101, onList: false },
      ]),
    ).toEqual({ upsert: [], remove: [100, 101], replaceChoiceOnly: [] });
  });
});

describe("linkChanges: a change of the replace choice alone (#227)", () => {
  const saved = { ctUserId: 101, ehEmployeeId: "40377", hasBaseline: true };

  it("changes only the replace choice of a pair with a stored Baseline: its Baseline and saved picks stay", () => {
    expect(linkChanges([saved], [{ ctUserId: 101, onList: true, ehEmployeeId: "40377", externalIdToReplace: "40377" }])).toEqual({
      upsert: [],
      remove: [],
      replaceChoiceOnly: [{ ctUserId: 101, externalIdToReplace: "40377" }],
    });
  });

  it("drops a saved replace the same way", () => {
    expect(linkChanges([{ ...saved, externalIdToReplace: "40377" }], [{ ctUserId: 101, onList: true, ehEmployeeId: "40377" }])).toEqual({
      upsert: [],
      remove: [],
      replaceChoiceOnly: [{ ctUserId: 101, externalIdToReplace: null }],
    });
  });

  it("re-writes a pair with no stored Baseline as before, so the stage takes one", () => {
    expect(linkChanges([{ ...saved, hasBaseline: false }], [{ ctUserId: 101, onList: true, ehEmployeeId: "40377", externalIdToReplace: "40377" }])).toEqual({
      upsert: [{ ctUserId: 101, ehEmployeeId: "40377", externalIdToReplace: "40377" }],
      remove: [],
      replaceChoiceOnly: [],
    });
  });

  it("writes it as an UPDATE of that column only", () => {
    expect(pendingLinkSql({ upsert: [], remove: [], replaceChoiceOnly: [{ ctUserId: 101, externalIdToReplace: "40377" }, { ctUserId: 102, externalIdToReplace: null }] }, 1)).toBe(
      "UPDATE pending_link SET external_id_to_replace = '40377' WHERE ct_user_id = 101;\n" +
        "UPDATE pending_link SET external_id_to_replace = NULL WHERE ct_user_id = 102;",
    );
  });
});

describe("pendingLinkSql", () => {
  it("upserts each link with when it was confirmed, writes a new hire as NULL, and deletes removed rows", () => {
    const sql = pendingLinkSql(
      { upsert: [{ ctUserId: 100, ehEmployeeId: "40213" }, { ctUserId: 101, ehEmployeeId: null }], remove: [102, 103], replaceChoiceOnly: [] },
      1762790400000,
    );
    expect(sql).toBe(
      "INSERT INTO pending_link (ct_user_id, eh_employee_id, confirmed_at) VALUES " +
        "(100, '40213', 1762790400000), (101, NULL, 1762790400000) " +
        "ON CONFLICT(ct_user_id) DO UPDATE SET eh_employee_id = excluded.eh_employee_id, confirmed_at = excluded.confirmed_at;\n" +
        "DELETE FROM pending_link WHERE ct_user_id IN (102, 103);",
    );
  });

  it("splits a big Link list into INSERTs D1 accepts, each statement on its own line", () => {
    // ~3 KB per Baseline, as on a real field map: 200 pairs is ~600 KB in one statement,
    // over D1's 100 KB cap (SQLITE_TOOBIG).
    const units = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`unit${i}`, "f".repeat(64)]));
    const upsert = Array.from({ length: 200 }, (_, i) => ({ ctUserId: 1000 + i, ehEmployeeId: String(40000 + i), baseline: { keyId: "k", units } }));
    const sql = pendingLinkSql({ upsert, remove: [], replaceChoiceOnly: [] }, 1)!;
    const lines = sql.split("\n");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.startsWith("INSERT INTO pending_link ")).toBe(true);
      expect(line.length).toBeLessThanOrEqual(MAX_STATEMENT_CHARS);
    }
    // Every pair written once, in order.
    const ids = [...sql.matchAll(/\((\d+), '/g)].map((m) => Number(m[1]));
    expect(ids).toEqual(upsert.map((r) => r.ctUserId));
  });

  it("is null when there is nothing to write, so the stage runs no command", () => {
    expect(pendingLinkSql({ upsert: [], remove: [], replaceChoiceOnly: [] }, 1762790400000)).toBeNull();
  });
});

describe("clearLinkBlockedSql (#227)", () => {
  it("releases each saved pair's Can't-link alert claims, so a re-run that still blocks posts again", () => {
    expect(clearLinkBlockedSql([100, 104], 1762790400000)).toBe(
      "UPDATE sync_meta SET num = 0, updated_at = 1762790400000 WHERE num > 0 AND key GLOB 'notice:link_blocked:*' " +
        "AND substr(key, 21, instr(substr(key, 21), ':') - 1) IN ('100', '104');",
    );
  });

  it("reads the user id from exactly where the sync's claim key puts it", async () => {
    const key = await noticeKey("link_blocked", 100, ["can't link: EH employee 40213 is gone from EH", "1"]);
    const from = 21;
    const rest = key.slice(from - 1);
    expect(rest.slice(0, rest.indexOf(":"))).toBe("100");
  });

  it("is null with no pair saved", () => {
    expect(clearLinkBlockedSql([], 1762790400000)).toBeNull();
  });
});

describe("scriptBatches", () => {
  it("keeps statements whole and in order, each batch inside the limit", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `UPDATE t SET a = ${i} WHERE b = '${"x".repeat(30)}';`);
    const batches = scriptBatches(lines.join("\n"), 120);
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) expect(b.length).toBeLessThanOrEqual(120);
    expect(batches.join("\n").split("\n")).toEqual(lines);
  });

  it("sends a small script as one call", () => {
    expect(scriptBatches("SELECT 1;\nSELECT 2;")).toEqual(["SELECT 1;\nSELECT 2;"]);
  });
});
