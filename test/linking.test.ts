import { describe, it, expect } from "vitest";
import { linkCounts, linkingState, linksToQueue, mayLink, pairsWaitingTheirTurn, parseLinkList, trialProgress } from "../src/sync/linking.js";

describe("which confirmed pairs may link (#258)", () => {
  it("nobody before the trial is started, only the trial pairs during it, everyone once released", () => {
    expect([mayLink("not_started", false), mayLink("not_started", true)]).toEqual([false, false]);
    expect([mayLink("trial", false), mayLink("trial", true)]).toEqual([false, true]);
    expect([mayLink("released", false), mayLink("released", true)]).toEqual([true, true]);
  });

  it("a deployment with no stored state, as one just updated has, is at not started", () => {
    expect(linkingState({})).toBe("not_started");
    expect(linkingState({ linking_started_at: 0, linking_released_at: 0 })).toBe("not_started");
    expect(linkingState({ linking_started_at: 5 })).toBe("trial");
    expect(linkingState({ linking_started_at: 5, linking_released_at: 9 })).toBe("released");
  });
});

/** One row as LINK_LIST_SQL returns it. */
const row = (over: Record<string, unknown>) => ({
  startedAt: 5,
  releasedAt: 0,
  ctUserId: 1,
  onList: 1,
  ehEmployeeId: "40213",
  queuedAt: null,
  hasMapRow: 0,
  mapEhEmployeeId: null,
  lastOutcome: null,
  externalId: null,
  linkedAt: null,
  approved: 0,
  archived: 0,
  inTrial: 0,
  trialOutcome: null,
  ...over,
});

describe("the Link list as every reader sees it (#258)", () => {
  const list = [
    row({ ctUserId: 1, inTrial: 1 }), // trial pair, not approved
    row({ ctUserId: 2 }), // waiting for release
    row({ ctUserId: 3, approved: 1, hasMapRow: 1, lastOutcome: "existing_match" }), // Held, waiting for release
    row({ ctUserId: 4, ehEmployeeId: null }), // new hire, not approved
    row({ ctUserId: 5, ehEmployeeId: null, approved: 1 }), // new hire, approved
    row({ ctUserId: 6, inTrial: 1, queuedAt: 7 }), // trial pair, already queued
    row({ ctUserId: 7, hasMapRow: 1, lastOutcome: "ok", mapEhEmployeeId: "9", externalId: "7" }), // synced before
  ];

  it("queues only the pairs that may link, and approved new hires", () => {
    expect(linksToQueue(parseLinkList(list))).toEqual([
      { ctUserId: 1, reason: "link" },
      { ctUserId: 5, reason: "approval" },
    ]);
    const released = parseLinkList(list.map((r) => ({ ...r, releasedAt: 9 })));
    expect(linksToQueue(released).map((j) => j.ctUserId)).toEqual([1, 2, 3, 5]);
    const notStarted = parseLinkList(list.map((r) => ({ ...r, startedAt: 0 })));
    expect(linksToQueue(notStarted).map((j) => j.ctUserId)).toEqual([5]);
  });

  it("knows the pairs whose turn hasn't come", () => {
    expect(pairsWaitingTheirTurn(parseLinkList(list))).toEqual([2, 3]);
  });

  it("counts only new hires as awaiting approval, and pairs as awaiting the start or the release", () => {
    expect(linkCounts(parseLinkList(list))).toEqual({ pending: 7, awaitingApproval: 1, awaitingStart: 0, awaitingRelease: 2 });
    expect(linkCounts(parseLinkList(list.map((r) => ({ ...r, startedAt: 0 }))))).toEqual({ pending: 7, awaitingApproval: 1, awaitingStart: 4, awaitingRelease: 0 });
    expect(linkCounts(parseLinkList(list.map((r) => ({ ...r, releasedAt: 9 }))))).toMatchObject({ awaitingStart: 0, awaitingRelease: 0 });
  });

  it("leaves people known to be archived out of every count (#263)", () => {
    const archived = (...ids: number[]) => parseLinkList(list.map((r) => ({ ...r, archived: ids.includes(r.ctUserId) ? 1 : 0 })));
    expect(linkCounts(archived(2, 4))).toEqual({ pending: 5, awaitingApproval: 0, awaitingStart: 0, awaitingRelease: 1 });
  });

  it("keeps the state when the Link list is empty", () => {
    const empty = parseLinkList([{ ...row({}), ctUserId: null }]);
    expect(empty).toMatchObject({ state: "trial", startedAt: 5, people: [] });
    expect(parseLinkList([]).state).toBe("not_started");
  });
});

describe("how far the trial has got (#258)", () => {
  const trial = (over: Record<string, unknown>) => row({ inTrial: 1, ...over });
  it("counts linked, couldn't link and still waiting, and leaves out one taken off the Link list", () => {
    const list = parseLinkList([
      trial({ ctUserId: 1, onList: 0, hasMapRow: 1, linkedAt: 8 }),
      trial({ ctUserId: 2, trialOutcome: "collision" }), // blocked
      trial({ ctUserId: 3, trialOutcome: "dead_letter" }), // every retry failed
      trial({ ctUserId: 4 }), // not tried yet
      trial({ ctUserId: 5, onList: 0 }), // taken off the list
      row({ ctUserId: 6 }), // not a trial pair
      trial({ ctUserId: 7, ehEmployeeId: null }), // marked a new hire since: no longer a pair
    ]);
    expect(trialProgress(list)).toEqual({ linked: 1, blocked: 2, waiting: 1 });
  });
});
