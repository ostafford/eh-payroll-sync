/**
 * The link stage's first run (#311): nobody is new until the admin says so,
 * and each answer is saved as it's given without taking effect. Everyone here is made up.
 */
import { describe, it, expect, vi } from "vitest";
import type { LinkAnswer } from "../scripts/lib/link-answers.js";
import type { LinkStageData } from "../scripts/lib/link-input.js";
import type { LinkScreen } from "../scripts/lib/link-screen.js";
import { runLinkStage, type LinkStageDeps } from "../scripts/lib/link-stage.js";

const AT = 1762790400000;
const user = (userId: number, firstName: string, lastName: string, phoneNumber?: string) => ({
  userId,
  firstName,
  lastName,
  email: `${firstName.toLowerCase()}@example.com`,
  ...(phoneNumber ? { phoneNumber } : {}),
  customFields: [],
});
const employee = (id: number, firstName: string, surname: string, emailAddress: string | null, mobilePhone: string | null = null) => ({
  id,
  firstName,
  surname,
  emailAddress,
  mobilePhone,
  externalId: null,
  status: "Active",
});
/** Jack matches exactly; Bill is William in EH; Ruby married since; Omar and Theo aren't in EH. */
const data = (over: Partial<LinkStageData> = {}): LinkStageData => ({
  ctUsers: [user(1, "Jack", "Mitchell"), user(2, "Bill", "Turner"), user(3, "Ruby", "Kelly", "+61400000001"), user(4, "Omar", "Haddad"), user(5, "Theo", "Fraser")],
  ehEmployees: [
    employee(51, "Jack", "Mitchell", "jack@example.com"),
    employee(52, "William", "Turner", "w.turner@example.com"),
    employee(53, "Ruby", "Marsh", null, "0400 000 001"),
  ],
  assignments: [],
  employeeMap: [],
  pendingLinks: [],
  heldDetails: [],
  payrollIdFrom: "userId",
  ...over,
});

/** Presses each key as the terminal would, then "save" (c, y) or "cancel" (Ctrl-C). */
function stage(keys: string[], end: "save" | "cancel", over: Partial<LinkStageDeps> = {}) {
  const out: string[] = [];
  let last: LinkScreen | undefined;
  const execute = vi.fn(async (_sql: string) => {});
  const inBackground = vi.fn(async (_sql: string) => {});
  const deps: LinkStageDeps = {
    load: async () => data(),
    drive: async (screen, answered) => {
      last = screen;
      for (const k of [...keys, ...(end === "save" ? ["c", "y"] : ["^c"])]) {
        const name = /^<(.+)>$/.exec(k)?.[1];
        const done = k === "^c" ? screen.press(undefined, { name: "c", ctrl: true }) : screen.press(name ? undefined : k, { name: name ?? k });
        if (done) return done;
        await answered();
      }
      throw new Error("the screen didn't end");
    },
    execute,
    executeInBackground: inBackground,
    readLinking: async () => ({ state: "not_started", startedAt: 0, people: [] }),
    confirm: async () => false,
    print: (line) => out.push(line),
    now: () => AT,
    ...over,
  };
  const calls = (fn: typeof execute) => fn.mock.calls.map(([sql]) => sql);
  return { run: () => runLinkStage(deps), finalSql: () => calls(execute).join("\n"), savedSql: () => calls(inBackground), out: () => out.join("\n"), screen: () => last! };
}
const undecided = (...ids: number[]) => `SELECT value, 'undecided', ${AT} FROM json_each('[${ids.join(",")}]')`;
const answer = (ctUserId: number, over: Partial<LinkAnswer>): LinkAnswer => ({ ctUserId, answer: "link", ehEmployeeId: null, externalIdToReplace: null, useConnecteam: null, ...over });

describe("a first run", () => {
  it("holds everyone left unanswered, the ones nobody matches included, and links only the exact match", async () => {
    const s = stage([], "save");
    await expect(s.run()).resolves.toBe("saved");
    expect(s.finalSql()).toContain(undecided(2, 3, 4, 5));
    expect(s.finalSql()).toContain("VALUES (1, '51', ");
    expect(s.finalSql()).not.toMatch(/'52'|'53'/);
    expect(s.out()).toMatch(/4 people were left undecided.*held, not created/);
  });

  it("records last that the list is finished, so anyone who joins later isn't asked about", async () => {
    const s = stage([], "save");
    await s.run();
    expect(s.finalSql().split("\n").at(-1)).toContain("('link_list_done_at', ");
  });

  it("puts each answer on the Link list: Enter never links a close name by itself", async () => {
    // Bill: Enter does nothing, 1 links him. Ruby: 2 is new hire. Omar: Enter is new hire.
    const s = stage(["<return>", "1", "2", "<return>"], "save");
    await s.run();
    expect(s.finalSql()).toContain(`(1, '51', ${AT}), (2, '52', ${AT}), (3, NULL, ${AT}), (4, NULL, ${AT}) `);
  });
});

describe("someone linked to the EH employee of a saved pair that isn't on the screen (archived)", () => {
  it("takes the archived person's pair off, says so, and holds them should they come back", async () => {
    const s = stage(["1"], "save", { load: async () => data({ pendingLinks: [{ ctUserId: 99, ehEmployeeId: "52" }] }) });
    await s.run();
    expect(s.finalSql()).toContain("DELETE FROM pending_link WHERE ct_user_id IN (99);");
    expect(s.finalSql()).toContain(undecided(99));
    expect(s.out()).toMatch(/1 person who isn't active in Connecteam.*came off the Link list/);
    expect(s.out()).toContain("3 people were left undecided");
  });
});

describe("before the first deploy, with nobody put on the Link list", () => {
  const noMatch = () => data({ ehEmployees: [employee(52, "William", "Turner", "w.turner@example.com")] });
  const first = (yes: boolean, asked: string[] = []) =>
    stage([], "save", { load: async () => noMatch(), beforeDeploy: { confirm: async (q) => (asked.push(q), yes) } });

  it("takes a yes to 'is nobody in EH?' as the answer for everyone without a match, and still holds a close name", async () => {
    const asked: string[] = [];
    const s = first(true, asked);
    await s.run();
    expect(asked[0]).toContain("except 1 person left undecided, who will be held");
    expect(s.finalSql()).toContain(undecided(2));
    expect(s.out()).toContain("1 person was left undecided");
  });

  it("saves nothing on a no", async () => {
    const s = first(false);
    await expect(s.run()).resolves.toBe("unconfirmed");
    expect(s.finalSql()).toBe("");
  });
});

describe("a finished list", () => {
  it("doesn't hold someone who joined since, even when it's saved again with nobody answering about them", async () => {
    const pendingLinks = [1, 2, 3, 4].map((ctUserId) => ({ ctUserId, ehEmployeeId: null }));
    const s = stage([], "save", { load: async () => data({ listDone: true, pendingLinks }) });
    await s.run();
    expect(s.finalSql()).toBe("");
  });
});

describe("answers saved as they're given", () => {
  it("saves each once, first marking everyone asked about as held, and touches nothing the sync acts on", async () => {
    const s = stage(["1", "<up>", "<down>", "2"], "cancel");
    await expect(s.run()).resolves.toBe("cancelled");
    const [first, second, ...rest] = s.savedSql();
    expect(rest).toEqual([]);
    expect(first).toContain(undecided(2, 3, 4, 5));
    expect(first).toContain(`VALUES (2, 'link', '52', NULL, NULL, ${AT});`);
    expect(second).toBe(
      "INSERT OR REPLACE INTO link_answer (ct_user_id, answer, eh_employee_id, external_id_to_replace, use_connecteam, saved_at) " +
        `VALUES (3, 'new_hire', NULL, NULL, NULL, ${AT});`,
    );
    expect(s.savedSql().join("\n")).not.toMatch(/pending_link|onboarding_state/);
    expect(s.finalSql()).toBe("");
    expect(s.out()).toMatch(/2 answers are saved, and none has taken effect.*Run the link stage again/);
  });

  it("takes back an answer the admin undoes", async () => {
    const s = stage(["1", "<up>", "u"], "cancel");
    await s.run();
    expect(s.savedSql().at(-1)).toBe("DELETE FROM link_answer WHERE ct_user_id IN (2);");
  });

  it("carries on from them on the next run, then clears them once they're on the Link list", async () => {
    const answers = [answer(2, { ehEmployeeId: "52" }), answer(4, { answer: "new_hire" })];
    const s = stage([], "save", { load: async () => data({ answers, undecided: [2, 3, 4, 5] }) });
    await s.run();
    expect(s.savedSql()).toEqual([]);
    expect(s.finalSql()).toContain(`(1, '51', ${AT}), (2, '52', ${AT}), (4, NULL, ${AT}) `);
    expect(s.finalSql()).toContain("DELETE FROM unlinked_user WHERE ct_user_id IN (SELECT value FROM json_each('[2,4]'));");
    expect(s.finalSql().split("\n").at(-1)).toBe("DELETE FROM link_answer;");
  });

  it("asks again about one that's no longer possible", async () => {
    const s = stage([], "cancel", { load: async () => data({ answers: [answer(2, { ehEmployeeId: "99" })], undecided: [2, 3, 4, 5] }) });
    await s.run();
    expect(s.screen().undecided()).toEqual([2, 3, 4, 5]);
  });

  it("says so when one can't be saved, and tries it again with the next", async () => {
    let fail = true;
    const sent: string[] = [];
    let shown = "";
    const s = stage(["1", "<up>"], "cancel", {
      executeInBackground: async (sql) => {
        sent.push(sql);
        if (fail) {
          fail = false;
          throw new Error(`failed: ${sql}`);
        }
      },
    });
    const run = s.run();
    await run;
    shown = s.screen().render({ columns: 100, rows: 30, color: false }).join("\n");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(shown).not.toContain("aren't saved yet");
    expect(s.out()).not.toContain("failed:");
  });

  it("warns at the end when they never could be", async () => {
    const s = stage(["1"], "cancel", { executeInBackground: async () => Promise.reject(new Error("offline")) });
    await s.run();
    expect(s.out()).toContain("Your last answers couldn't be saved");
    expect(s.screen().render({ columns: 60, rows: 30, color: false }).join(" ").replace(/\s+/g, " ")).toContain("Your last answers aren't saved yet. Trying again at the next key.");
  });

  it("waits for an answer still being saved before finishing, so it can't come back after they're cleared", async () => {
    const order: string[] = [];
    const s = stage([], "save", {
      drive: async (screen, answered) => {
        screen.press("1", { name: "1" });
        void answered();
        screen.press("c", { name: "c" });
        return screen.press("y", { name: "y" }) as "save";
      },
      executeInBackground: async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push("answer");
      },
      execute: async (sql) => void order.push(sql.endsWith("DELETE FROM link_answer;") ? "finish" : sql),
    });
    await s.run();
    expect(order).toEqual(["answer", "finish"]);
  });

  it("holds someone whose earlier \"don't link\" is undone, and keeps it that way for the next run", async () => {
    const s = stage(["<tab>", "u"], "cancel", { load: async () => data({ dontLink: [2], undecided: [3, 4, 5] }) });
    await s.run();
    expect(s.savedSql().join("\n")).toContain(undecided(2));
  });

  it("records \"don't link\" again when it's undone and then given back", async () => {
    const s = stage(["<tab>", "u", "x"], "save", { load: async () => data({ dontLink: [2], undecided: [3, 4, 5] }) });
    await s.run();
    expect(s.finalSql()).toContain(`SELECT value, 'dont_link', ${AT} FROM json_each('[2]')`);
  });

  it("clears a hold that may have been written though the write said it failed", async () => {
    const s = stage(["1", "2", "<return>"], "save", { executeInBackground: async () => Promise.reject(new Error("timed out")) });
    await s.run();
    expect(s.finalSql()).toMatch(/DELETE FROM unlinked_user WHERE ct_user_id IN \(SELECT value FROM json_each\('\[2,3,4\]'\)\)/);
  });

  it("keeps the answers still waiting to be saved when the admin says no before the first deploy", async () => {
    const sent: string[] = [];
    const s = stage([], "save", {
      beforeDeploy: { confirm: async () => false },
      load: async () => data({ ehEmployees: data().ehEmployees.slice(1) }),
      drive: async (screen, answered) => {
        screen.press("<tab>", { name: "tab" });
        screen.press(undefined, { name: "down" });
        screen.press("x", { name: "x" });
        void answered();
        screen.press(undefined, { name: "down" });
        screen.press("x", { name: "x" });
        screen.press("c", { name: "c" });
        return screen.press("y", { name: "y" }) as "save";
      },
      executeInBackground: async (sql) => {
        await new Promise((r) => setTimeout(r, 10));
        sent.push(sql);
      },
    });
    await expect(s.run()).resolves.toBe("unconfirmed");
    expect(sent.join("\n")).toContain("VALUES (2, 'dont_link'");
    expect(sent.join("\n")).toContain("VALUES (3, 'dont_link'");
    expect(s.out()).toContain("2 answers are saved");
  });

  it("writes none in a rehearsal", async () => {
    const s = stage(["1"], "save", { rehearsal: true });
    await s.run();
    expect(s.savedSql()).toEqual([]);
    expect(s.finalSql()).toBe("");
  });
});
