/** The link stage's saved answers (#311), against real local D1. */
import { env } from "cloudflare:test";
import { beforeEach, describe, it, expect } from "vitest";
import { CLEAR_ANSWERS_SQL, LINK_ANSWERS_SQL, LINK_LIST_DONE_AT, parseLinkAnswers, saveAnswersSql, type LinkAnswer } from "../../scripts/lib/link-answers.js";
import { setMarkerSql } from "../../scripts/lib/link-changes.js";

const run = async (sql: string | null) => {
  for (const line of (sql ?? "").split("\n").filter(Boolean)) await env.DB.prepare(line).run();
};
const read = async () => parseLinkAnswers((await env.DB.prepare(LINK_ANSWERS_SQL).all()).results);
const link: LinkAnswer = { ctUserId: 1, answer: "link", ehEmployeeId: "51", externalIdToReplace: "it's 9", useConnecteam: ["bank", "address"] };
const keep: LinkAnswer = { ctUserId: 2, answer: "link", ehEmployeeId: "52", externalIdToReplace: "", useConnecteam: [] };
const fresh: LinkAnswer = { ctUserId: 3, answer: "new_hire", ehEmployeeId: null, externalIdToReplace: null, useConnecteam: null };

beforeEach(async () => {
  await run(`${CLEAR_ANSWERS_SQL}\nDELETE FROM sync_meta;`);
});

describe("saved answers", () => {
  it("reads nothing saved and the list not finished, then finished", async () => {
    expect(await read()).toEqual({ listDone: false, answers: [] });
    await run(setMarkerSql(LINK_LIST_DONE_AT, 5));
    expect(await read()).toEqual({ listDone: true, answers: [] });
  });

  it("brings back exactly what was saved, then only the changes", async () => {
    await run(saveAnswersSql([], [link, keep, fresh], 1));
    expect((await read()).answers).toEqual([link, keep, fresh]);
    const changed: LinkAnswer = { ...fresh, answer: "dont_link" };
    const sql = saveAnswersSql([link, keep, fresh], [link, changed], 2);
    expect(sql!.split("\n")).toHaveLength(2);
    await run(sql);
    expect((await read()).answers).toEqual([link, changed]);
    expect(saveAnswersSql([link, changed], [link, changed], 3)).toBeNull();
  });
});
