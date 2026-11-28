import { describe, it, expect } from "vitest";
import { clearLinkBlockedSql, linkChanges, pendingLinkSql } from "../scripts/lib/link-changes.js";
import { noticeKey } from "../src/sync/notices.js";

describe("linkChanges", () => {
  it("adds a link the admin chose for someone not yet on the Link list", () => {
    expect(linkChanges([], [{ ctUserId: 100, onList: true, ehEmployeeId: "40213" }])).toEqual({
      upsert: [{ ctUserId: 100, ehEmployeeId: "40213" }],
      remove: [],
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
    ).toEqual({ upsert: [], remove: [] });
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
    ).toEqual({ upsert: [], remove: [100, 101] });
  });
});

describe("pendingLinkSql", () => {
  it("upserts each link with when it was confirmed, writes a new hire as NULL, and deletes removed rows", () => {
    const sql = pendingLinkSql(
      { upsert: [{ ctUserId: 100, ehEmployeeId: "40213" }, { ctUserId: 101, ehEmployeeId: null }], remove: [102, 103] },
      1762790400000,
    );
    expect(sql).toBe(
      "INSERT INTO pending_link (ct_user_id, eh_employee_id, confirmed_at) VALUES " +
        "(100, '40213', 1762790400000), (101, NULL, 1762790400000) " +
        "ON CONFLICT(ct_user_id) DO UPDATE SET eh_employee_id = excluded.eh_employee_id, confirmed_at = excluded.confirmed_at;\n" +
        "DELETE FROM pending_link WHERE ct_user_id IN (102, 103);",
    );
  });

  it("is null when there is nothing to write, so the stage runs no command", () => {
    expect(pendingLinkSql({ upsert: [], remove: [] }, 1762790400000)).toBeNull();
  });
});

describe("clearLinkBlockedSql (#227)", () => {
  it("releases each saved pair's Can't-link alert claims, so a re-run that still blocks posts again", () => {
    expect(clearLinkBlockedSql([100, 104], 1762790400000)).toBe(
      "UPDATE sync_meta SET num = 0, updated_at = 1762790400000 WHERE num > 0 AND " +
        "(key GLOB 'notice:link_blocked:100:*' OR key GLOB 'notice:link_blocked:104:*');",
    );
  });

  it("matches the key the sync claims the alert under, and no one else's", async () => {
    const glob = (id: number) => new RegExp(`^${clearLinkBlockedSql([id], 0)!.match(/GLOB '([^']+)'/)![1]!.replace("*", ".*")}$`);
    const key = await noticeKey("link_blocked", 100, ["can't link: EH employee 40213 is gone from EH", "1"]);
    expect(key).toMatch(glob(100));
    expect(key).not.toMatch(glob(10));
    expect(await noticeKey("link", 100, ["40213"])).not.toMatch(glob(100));
  });

  it("is null with no pair saved", () => {
    expect(clearLinkBlockedSql([], 1762790400000)).toBeNull();
  });
});
