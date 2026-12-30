/**
 * The storage linking builds on (ADR-0009, ADR-0010), against real local D1
 * with every migration applied: `pending_link` rows and the linked state on
 * `employee_map`.
 */
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { diffAssignments } from "../../src/cron/sweep.js";
import { SyncStore } from "../../src/db/store.js";
import { releaseLinkingSql, startTrialSql } from "../../scripts/lib/link-changes.js";
import { deriveRosterEntry } from "../../src/status/roster.js";

const store = new SyncStore(env.DB);
const baseline = { keyId: "k1", units: { phone: "fp-phone", bankAccount1: "fp-bank" } };

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM employee_map"),
    env.DB.prepare("DELETE FROM pending_link"),
    env.DB.prepare("DELETE FROM onboarding_state"),
    env.DB.prepare("DELETE FROM link_trial"),
    env.DB.prepare("DELETE FROM sync_meta"),
    env.DB.prepare("DELETE FROM sync_log"),
  ]);
});

/** Run the link stage's own statements, as `wrangler d1 execute` would. */
const run = (sql: string) => env.DB.batch(sql.split("\n").map((s) => env.DB.prepare(s)));
const release = () => run(releaseLinkingSql(500));

describe("swapMarker (ADR-0007, row 6k)", () => {
  it("of two jobs one sets a marker, and only from the value it holds can it be changed", async () => {
    expect((await Promise.all([store.swapMarker("m", 0, 5), store.swapMarker("m", 0, 6)])).filter(Boolean)).toHaveLength(1);
    await store.setMarker("m", 5);

    expect(await store.swapMarker("m", 4, 0)).toBe(false);
    expect(await store.readMeta(["m"])).toEqual({ m: 5 });
    expect(await store.swapMarker("m", 5, 0)).toBe(true);
    expect(await store.swapMarker("m", 0, 7)).toBe(true);
    expect(await store.readMeta(["m"])).toEqual({ m: 7 });
  });

  it("a marker never set can't be changed from a value", async () => {
    expect(await store.swapMarker("m", 5, 0)).toBe(false);
    expect(await store.readMeta(["m"])).toEqual({ m: 0 });
  });
});

describe("countLinkList (#156)", () => {
  it("counts every pending link, the new hires not approved yet, and the pairs waiting to be started or released (#258)", async () => {
    expect(await store.countLinkList()).toEqual({ pending: 0, awaitingApproval: 0, awaitingStart: 0, awaitingRelease: 0 });

    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "41", confirmedAt: 1 }); // no assignment seen yet
    await store.savePendingLink({ ctUserId: 2, ehEmployeeId: "42", confirmedAt: 1 }); // in progress
    await store.savePendingLink({ ctUserId: 3, ehEmployeeId: null, confirmedAt: 1 }); // approved, waiting on the sync
    await store.savePendingLink({ ctUserId: 4, ehEmployeeId: null, confirmedAt: 1 }); // a new hire, not approved
    await store.writeOnboardingState(
      [
        { id: 1002, userId: 2, status: "in_progress", isWaitingApproval: true },
        { id: 1003, userId: 3, status: "completed", isWaitingApproval: false },
      ],
      1,
    );

    expect(await store.countLinkList()).toEqual({ pending: 4, awaitingApproval: 1, awaitingStart: 2, awaitingRelease: 0 });
    await run(startTrialSql([1], 400));
    expect(await store.countLinkList()).toEqual({ pending: 4, awaitingApproval: 1, awaitingStart: 0, awaitingRelease: 1 });
    await release();
    expect(await store.countLinkList()).toEqual({ pending: 4, awaitingApproval: 1, awaitingStart: 0, awaitingRelease: 0 });
  });
});

describe("pending_link", () => {
  it("adds, reads, lists and deletes a pending link", async () => {
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "40213", confirmedAt: 100 });
    await store.savePendingLink({ ctUserId: 2, ehEmployeeId: null, confirmedAt: 200 });

    expect(await store.getPendingLink(1)).toEqual({ ctUserId: 1, ehEmployeeId: "40213", confirmedAt: 100 });
    expect(await store.getPendingLink(2)).toEqual({ ctUserId: 2, ehEmployeeId: null, confirmedAt: 200 });
    expect((await store.listPendingLinks()).map((l) => l.ctUserId).sort()).toEqual([1, 2]);

    await store.deletePendingLink(1);
    expect(await store.getPendingLink(1)).toBeNull();
    expect(await store.listPendingLinks()).toHaveLength(1);
  });

  it("replaces a person's pending link rather than adding a second", async () => {
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "40213", confirmedAt: 100 });
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "40999", confirmedAt: 300 });
    expect(await store.listPendingLinks()).toEqual([{ ctUserId: 1, ehEmployeeId: "40999", confirmedAt: 300 }]);
  });

  it("keeps the External ID the admin saw when they chose to replace it (#226), and clears it when they don't any more", async () => {
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "40213", confirmedAt: 100, externalIdToReplace: "99999" });
    expect(await store.getPendingLink(1)).toEqual({ ctUserId: 1, ehEmployeeId: "40213", confirmedAt: 100, externalIdToReplace: "99999" });
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "40213", confirmedAt: 200 });
    expect(await store.getPendingLink(1)).toEqual({ ctUserId: 1, ehEmployeeId: "40213", confirmedAt: 200 });
  });

  it("deleting someone with no pending link is a no-op", async () => {
    await expect(store.deletePendingLink(99)).resolves.toBeUndefined();
  });
});

describe("linked state on employee_map", () => {
  const link = { ctUserId: 7, ehEmployeeId: "40213", lastSyncedTs: 1, lastPayloadHash: "h", lastOutcome: "ok" as const };

  it("an ordinary row is not linked and has no baseline", async () => {
    await store.saveEmployeeLink(link);
    const row = await store.getEmployeeLink(7);
    expect(row?.linkedAt).toBeNull();
    expect(row?.baseline).toBeNull();
  });

  it("marks a row linked with its first baseline, then replaces the baseline", async () => {
    await store.saveEmployeeLink(link);
    await store.markLinked(7, 5000, baseline);
    expect(await store.getEmployeeLink(7)).toMatchObject({ linkedAt: 5000, baseline });

    const rolled = { keyId: "k1", units: { ...baseline.units, phone: "fp-phone-2" } };
    await store.saveBaseline(7, rolled);
    expect(await store.getEmployeeLink(7)).toMatchObject({ linkedAt: 5000, baseline: rolled });
  });

  it("a later full save keeps the linked state", async () => {
    await store.saveEmployeeLink(link);
    await store.markLinked(7, 5000, baseline);
    await store.saveEmployeeLink({ ...link, lastPayloadHash: "h2" });
    expect(await store.getEmployeeLink(7)).toMatchObject({ linkedAt: 5000, baseline, lastPayloadHash: "h2" });
  });

  it("stores fingerprints and the key id, nothing else", async () => {
    await store.saveEmployeeLink(link);
    await store.markLinked(7, 5000, baseline);
    const raw = await env.DB.prepare("SELECT baseline FROM employee_map WHERE ct_user_id = 7").first<{ baseline: string }>();
    expect(JSON.parse(raw!.baseline)).toEqual(baseline);
  });

  it("keeps a Baseline's record that its rules' units are listed (#266)", async () => {
    await store.saveEmployeeLink(link);
    const known = { ...baseline, filled: { phone: ["phone"], super: [] }, rulesKnown: true as const };
    await store.markLinked(7, 5000, known);
    expect((await store.getEmployeeLink(7))!.baseline).toEqual(known);
  });

  it("keeps a Baseline's self-managed fund fingerprint, and that there was none", async () => {
    await store.saveEmployeeLink(link);
    for (const smsfFingerprint of ["fp-smsf", null]) {
      await store.markLinked(7, 5000, { ...baseline, smsfFingerprint });
      expect((await store.getEmployeeLink(7))!.baseline).toEqual({ ...baseline, smsfFingerprint });
    }
  });

  it("a baseline that can't be read comes back as null, not an error", async () => {
    await store.saveEmployeeLink(link);
    await env.DB.prepare("UPDATE employee_map SET linked_at = 1, baseline = 'not json' WHERE ct_user_id = 7").run();
    expect((await store.getEmployeeLink(7))?.baseline).toBeNull();
  });
});

describe("completeLink", () => {
  const patch = { ctUserId: 7, ehEmployeeId: "40213", lastSyncedTs: 1, lastPayloadHash: "h", lastOutcome: "ok" as const };

  it("saves the row linked with its Baseline and deletes the pending link, together", async () => {
    await store.savePendingLink({ ctUserId: 7, ehEmployeeId: "40213", confirmedAt: 100 });
    await store.completeLink(patch, 5000, baseline);

    expect(await store.getEmployeeLink(7)).toMatchObject({ ...patch, linkedAt: 5000, baseline, failureCycleCount: 0 });
    expect(await store.getPendingLink(7)).toBeNull();
  });

  it("links a Held employee's existing row", async () => {
    await store.saveEmployeeLink({ ...patch, ehEmployeeId: null, lastPayloadHash: null, lastOutcome: "existing_match" });
    await store.completeLink(patch, 5000, baseline);
    expect(await store.getEmployeeLink(7)).toMatchObject({ ehEmployeeId: "40213", lastOutcome: "ok", linkedAt: 5000 });
  });

  it("shows a Linked employee in the roster as ready and linked", async () => {
    await store.completeLink(patch, 5000, baseline);
    await store.saveEmployeeLink({ ...patch, ctUserId: 8 });
    const entries = (await store.listRosterRows()).map(deriveRosterEntry);
    expect(entries).toEqual([
      { ctUserId: 7, ehEmployeeId: "40213", state: "ready", reasons: [], linked: true },
      { ctUserId: 8, ehEmployeeId: "40213", state: "ready", reasons: [] },
    ]);
  });
});

describe("the stored match key (ADR-0011)", () => {
  const patch = { ctUserId: 7, ehEmployeeId: "40213", lastSyncedTs: 1, lastPayloadHash: "h", lastOutcome: "ok" as const };

  it("keeps the first key saved; a later save can't replace or clear it", async () => {
    await store.saveEmployeeLink({ ...patch, externalId: "P-100" });
    await store.saveEmployeeLink({ ...patch, lastPayloadHash: "h2", externalId: "P-200" });
    await store.saveEmployeeLink({ ...patch, lastPayloadHash: "h3", externalId: null });
    await store.saveEmployeeLink({ ...patch, lastPayloadHash: "h4" });
    expect(await store.getEmployeeLink(7)).toMatchObject({ externalId: "P-100", lastPayloadHash: "h4" });
  });

  it("a row saved without one has none", async () => {
    await store.saveEmployeeLink({ ...patch, ehEmployeeId: null, lastOutcome: "existing_match" });
    expect((await store.getEmployeeLink(7))?.externalId).toBeNull();
  });

  it("a link stores the key it was made with", async () => {
    await store.saveEmployeeLink({ ...patch, ehEmployeeId: null, lastOutcome: "existing_match" });
    await store.completeLink({ ...patch, externalId: "P-100" }, 5000, baseline);
    expect((await store.getEmployeeLink(7))?.externalId).toBe("P-100");
  });
});

describe("migration 0006 backfill", () => {
  // Setup already applied every migration, so re-run 0006 minus its ALTER
  // (the column exists) over rows shaped as they were before it: no key stored.
  const backfill = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0006_"))!.queries.filter(
    (q) => !/^\s*ALTER\s/i.test(q),
  );

  it("gives each row EH accepted a write for its userId, and leaves the rest without a key", async () => {
    const link = { lastSyncedTs: 1, lastPayloadHash: "h", lastOutcome: "ok" as const };
    await store.saveEmployeeLink({ ...link, ctUserId: 7, ehEmployeeId: "40213" });
    await store.completeLink({ ...link, ctUserId: 8, ehEmployeeId: "40214" }, 5000, baseline);
    await store.saveEmployeeLink({ ...link, ctUserId: 9, ehEmployeeId: null, lastPayloadHash: null, lastOutcome: "existing_match" });
    await store.setFailureCount(10, 1);
    await env.DB.prepare("UPDATE employee_map SET external_id = NULL").run();

    for (const q of backfill) await env.DB.prepare(q).run();

    const keys = Object.fromEntries(
      await Promise.all([7, 8, 9, 10].map(async (id) => [id, (await store.getEmployeeLink(id))?.externalId])),
    );
    expect(keys).toEqual({ 7: "7", 8: "8", 9: null, 10: null });
  });
});

describe("pending links the sweep picks up (#155)", () => {
  const approve = (ctUserId: number, status: "completed" | "in_progress" = "completed") =>
    store.writeOnboardingState([{ id: ctUserId + 1000, userId: ctUserId, status, isWaitingApproval: false }], 1);
  const pending = (ctUserId: number) => store.savePendingLink({ ctUserId, ehEmployeeId: "40213", confirmedAt: 100 });

  const listed = async () => (await store.listUnsyncedLinks()).map((j) => j.ctUserId);

  it("lists nobody on a deployment that was only updated: approved, in progress, no pack or Held (#258)", async () => {
    await approve(1);
    await approve(2, "in_progress");
    for (const id of [1, 2, 3, 4]) await pending(id);
    await store.saveEmployeeLink({ ctUserId: 4, ehEmployeeId: null, lastSyncedTs: 1, lastPayloadHash: null, lastOutcome: "existing_match" });
    expect(await listed()).toEqual([]);
    for (const id of [1, 2, 3, 4]) expect(await store.mayLinkNow(id)).toBe(false);
  });

  it("in the trial lists only the trial pairs (#258)", async () => {
    for (const id of [1, 2, 3]) await pending(id);
    await run(startTrialSql([1, 3], 400));
    expect(await store.listUnsyncedLinks()).toEqual([
      { ctUserId: 1, reason: "link" },
      { ctUserId: 3, reason: "link" },
    ]);
    expect([await store.mayLinkNow(1), await store.mayLinkNow(2), await store.mayLinkNow(3)]).toEqual([true, false, true]);
  });

  it("a waiting pair the sweep marked queued on its approval is listed again once released; a tried trial pair isn't (#258)", async () => {
    for (const id of [1, 2]) await pending(id);
    await run(startTrialSql([1], 400));
    await store.markLinksQueued([1, 2]); // the trial pair's job, and the other's approval
    await release();
    expect(await listed()).toEqual([2]);
    expect(await store.mayLinkNow(2)).toBe(true);
  });

  it("once released, a pair confirmed in a later save is listed with no second trial (#258)", async () => {
    await release();
    await pending(9);
    expect(await listed()).toEqual([9]);
  });

  it("a pair marked as a new hire is listed only once approved, whatever the state (#155, #258)", async () => {
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: null, confirmedAt: 100 });
    await store.savePendingLink({ ctUserId: 2, ehEmployeeId: null, confirmedAt: 100 });
    await approve(1);
    expect(await store.listUnsyncedLinks()).toEqual([{ ctUserId: 1, reason: "approval" }]);
    await release();
    expect(await store.listUnsyncedLinks()).toEqual([{ ctUserId: 1, reason: "approval" }]);
  });

  it("once released, lists every never-synced pair: approved, in progress, no pack seen or Held (#258)", async () => {
    await release();
    await approve(1);
    await pending(1); // approved
    await approve(2); // approved, no pending link
    await approve(3, "in_progress");
    await pending(3); // in progress
    await approve(4);
    await pending(4);
    await store.saveEmployeeLink({ ctUserId: 4, ehEmployeeId: null, lastSyncedTs: 1, lastPayloadHash: null, lastOutcome: "existing_match" }); // Held
    await pending(5); // no pack seen
    await pending(6);
    await store.saveEmployeeLink({ ctUserId: 6, ehEmployeeId: "6", lastSyncedTs: 1, lastPayloadHash: "h", lastOutcome: "ok" }); // synced before

    expect(await listed()).toEqual([1, 3, 4, 5]);
  });

  it("drops someone once marked queued, until their link is confirmed again", async () => {
    await release();
    await pending(1);

    await store.markLinksQueued([1, 99]); // 99 is a fresh approval with no pending link: a no-op
    expect(await store.listUnsyncedLinks()).toEqual([]);

    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "40999", confirmedAt: 300 });
    expect(await listed()).toEqual([1]);
    expect(await store.getPendingLink(1)).toEqual({ ctUserId: 1, ehEmployeeId: "40999", confirmedAt: 300 });
  });
});

describe("a saved pair is retried by the sweep (#229)", () => {
  const approve = (ctUserId: number) =>
    store.writeOnboardingState([{ id: ctUserId + 1000, userId: ctUserId, status: "completed", isWaitingApproval: false }], 1);

  it("the link stage's save clears the queued marker, changed or not, so an approved pair is queued again", async () => {
    const { pendingLinkSql, requeueLinksSql } = await import("../../scripts/lib/link-changes.js");
    await release();
    await approve(1);
    await approve(2);
    await store.savePendingLink({ ctUserId: 1, ehEmployeeId: "40213", confirmedAt: 100 });
    await store.savePendingLink({ ctUserId: 2, ehEmployeeId: "40377", confirmedAt: 100 });
    await store.markLinksQueued([1, 2]); // both tried, and blocked
    expect(await store.listUnsyncedLinks()).toEqual([]);

    // Pair 1 re-saved (a new Baseline), pair 2 unchanged: both are on the list.
    const sql = pendingLinkSql({ upsert: [{ ctUserId: 1, ehEmployeeId: "40213", baseline: null }], remove: [], replaceChoiceOnly: [] }, 200);
    await env.DB.exec(`${sql}\n${requeueLinksSql([1, 2])}`);
    expect((await store.listUnsyncedLinks()).map((j) => j.ctUserId)).toEqual([1, 2]);
  });

  it("a pair approved while waiting, then marked a new hire, is seen as just approved by the next sweep (#258)", async () => {
    const { sweepAgainSql } = await import("../../scripts/lib/link-changes.js");
    await approve(1);
    await approve(3);
    await store.writeOnboardingState([{ id: 1002, userId: 2, status: "in_progress", isWaitingApproval: false }], 1);
    await env.DB.prepare(sweepAgainSql([1, 2])!).run();
    const prior = new Map((await store.readOnboardingState()).map((r) => [r.assignmentId, r] as const));
    const now = [1, 2, 3].map((id) => ({ id: id + 1000, userId: id, status: id === 2 ? ("in_progress" as const) : ("completed" as const), isWaitingApproval: false }));
    expect(diffAssignments(now, prior, 20).toEnqueue.map((a) => a.userId)).toEqual([1]);
    expect(sweepAgainSql([])).toBeNull();
  });

  it("works for 2,000 pairs in one statement", async () => {
    const { requeueLinksSql } = await import("../../scripts/lib/link-changes.js");
    const ids = Array.from({ length: 2000 }, (_, i) => 5000 + i);
    await env.DB.prepare(requeueLinksSql(ids)!).run();
    expect(requeueLinksSql([])).toBeNull();
  });
});

describe("Held employees the daily recheck re-queues (#155)", () => {
  const row = (ctUserId: number, lastOutcome: string, updatedAt: number) =>
    env.DB.prepare("INSERT INTO employee_map (ct_user_id, last_outcome, updated_at) VALUES (?, ?, ?)")
      .bind(ctUserId, lastOutcome, updatedAt)
      .run();

  it("lists every existing_match row, least recently updated first, and nobody else", async () => {
    await row(1, "existing_match", 300);
    await row(2, "ok", 100);
    await row(3, "existing_match", 100);
    await row(4, "follow_up", 200);
    await row(5, "existing_match", 200);

    expect(await store.listHeldLinks()).toEqual([3, 5, 1]);

    // A confirmed pair whose turn hasn't come is left out, so it doesn't take
    // one of the recheck's places every day; one marked as a new hire stays (#258).
    await store.savePendingLink({ ctUserId: 3, ehEmployeeId: "40213", confirmedAt: 1 });
    await store.savePendingLink({ ctUserId: 5, ehEmployeeId: null, confirmedAt: 1 });
    expect(await store.listHeldLinks()).toEqual([5, 1]);
    await run(startTrialSql([3], 400));
    expect(await store.listHeldLinks()).toEqual([3, 5, 1]);
  });
});

describe("releasing a saved pair's Can't-link alert claims (#227)", () => {
  it("lets that person's alert post again, and leaves everyone else's claims and other kinds held", async () => {
    const { clearLinkBlockedSql } = await import("../../scripts/lib/link-changes.js");
    const { noticeKey, shouldPostNotice, HELD_NOTICE_DEDUPE_MS } = await import("../../src/sync/notices.js");
    const week = HELD_NOTICE_DEDUPE_MS;
    const blocked = await noticeKey("link_blocked", 100, ["can't link: EH employee 40213 is gone from EH", "1"]);
    const copied = await noticeKey("link_blocked", 100, ["can't link: EH employee 40213 is already linked to Connecteam user 7"]);
    const otherUser = await noticeKey("link_blocked", 10, ["can't link: EH employee 40213 is gone from EH", "1"]);
    const otherKind = await noticeKey("link", 100, ["40213"]);
    for (const key of [blocked, copied, otherUser, otherKind]) expect(await shouldPostNotice(store, key, week, 1_000)).toBe(true);

    await env.DB.prepare(clearLinkBlockedSql([100], 2_000)!).run();

    expect(await shouldPostNotice(store, blocked, week, 3_000)).toBe(true);
    expect(await shouldPostNotice(store, copied, week, 3_000)).toBe(true);
    expect(await shouldPostNotice(store, otherUser, week, 3_000)).toBe(false);
    expect(await shouldPostNotice(store, otherKind, week, 3_000)).toBe(false);
  });
});

describe("releasing Can't-link claims for a large Link list (#227)", () => {
  it("works for 2,000 pairs: D1 caps an expression's depth at 100, so it can't be one OR per pair", async () => {
    const { clearLinkBlockedSql } = await import("../../scripts/lib/link-changes.js");
    const { noticeKey, shouldPostNotice, HELD_NOTICE_DEDUPE_MS } = await import("../../src/sync/notices.js");
    const week = HELD_NOTICE_DEDUPE_MS;
    const ids = Array.from({ length: 2000 }, (_, i) => 5000 + i);
    const first = await noticeKey("link_blocked", 5000, ["can't link: EH employee 1 is gone from EH"]);
    const last = await noticeKey("link_blocked", 6999, ["can't link: EH employee 2 is gone from EH"]);
    const outside = await noticeKey("link_blocked", 7000, ["can't link: EH employee 3 is gone from EH"]);
    for (const key of [first, last, outside]) expect(await shouldPostNotice(store, key, week, 1_000)).toBe(true);

    // As the link stage sends it: the pending-link statement, then the release, in one string.
    const { pendingLinkSql } = await import("../../scripts/lib/link-changes.js");
    const upsert = ids.map((ctUserId) => ({ ctUserId, ehEmployeeId: String(ctUserId) }));
    await env.DB.exec(`${pendingLinkSql({ upsert, remove: [], replaceChoiceOnly: [] }, 2_000)}\n${clearLinkBlockedSql(ids, 2_000)}`);
    expect(await store.getPendingLink(6999)).toMatchObject({ ehEmployeeId: "6999", confirmedAt: 2_000 });

    expect(await shouldPostNotice(store, first, week, 3_000)).toBe(true);
    expect(await shouldPostNotice(store, last, week, 3_000)).toBe(true);
    expect(await shouldPostNotice(store, outside, week, 3_000)).toBe(false);
  });
});
