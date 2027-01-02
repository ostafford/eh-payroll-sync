/** `npm run save-settings` (#305) against a real local D1: what it saves, what it says, and what it leaves alone. */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { readFieldMap } from "../../src/mapping/loader.js";
import { parseFieldMap } from "../../src/mapping/schema.js";
import { DIFFERS, DONE, FAILED, NO_DATABASE, SAVED_SQL, runSettings, type Mode, type SavedRow } from "../../scripts/lib/saved-settings.js";
import fieldMap from "../fixtures/demo-field-map.json" with { type: "json" };
import leaveTypes from "../fixtures/leave-types.json" with { type: "json" };

const picks = { BSB: { id: 42923223 }, Title: { skip: true } };
const FILES = { field_map: fieldMap as unknown, field_picks: picks as unknown, leave_types: leaveTypes as unknown };
const PATHS = { field_map: "clients/self/field-map.json", field_picks: "clients/self/field-picks.json", leave_types: "clients/self/leave-types.json" };

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare("DELETE FROM client_settings"), env.DB.prepare("DELETE FROM sync_meta")]);
});

async function run(mode: Mode, files: Partial<Record<keyof typeof FILES, unknown>> = FILES, database = true) {
  const out: string[] = [];
  const written: Record<string, string> = {};
  let writes = 0;
  const code = await runSettings(
    mode,
    {
      files: Object.entries(files).map(([key, value]) => ({
        key: key as keyof typeof FILES,
        path: PATHS[key as keyof typeof FILES],
        text: value === undefined || typeof value === "string" ? (value as string | undefined) : JSON.stringify(value, null, 2),
      })),
      readSaved: async () => (database ? (await env.DB.prepare(SAVED_SQL).all<SavedRow>()).results : null),
      execute: async (statements) => {
        writes++;
        for (const sql of statements) await env.DB.prepare(sql).run();
      },
      replaceFile: (path, text) => {
        written[path] = text;
        return `${path}.old`;
      },
      print: (line) => out.push(line),
    },
    1_700_000_000_000,
  );
  return { code, out: out.join("\n"), written, writes };
}

const rows = async () => (await env.DB.prepare("SELECT key, value, saved_at FROM client_settings ORDER BY key").all<{ key: string; value: string }>()).results;
const changed = { ...fieldMap, messages: { ...fieldMap.messages, adminSuccess: false } };

describe("an update (--if-missing)", () => {
  it("saves the built-in settings once: the second time changes nothing", async () => {
    expect((await run("if-missing")).code).toBe(DONE);
    const first = await rows();
    expect(first.map((r) => r.key)).toEqual(["field_map", "field_picks", "leave_types"]);
    expect(await readFieldMap(env.DB)).toEqual(parseFieldMap(fieldMap));

    const again = await run("if-missing");
    expect(again).toMatchObject({ code: DONE, writes: 0, out: "" });
    expect(await rows()).toEqual(first);
  });

  it("keeps the saved map when the file differs, and says what differs and what to do", async () => {
    await run("save");
    const { code, out, writes } = await run("if-missing", { ...FILES, field_map: changed });
    expect({ code, writes }).toEqual({ code: DONE, writes: 0 });
    expect(out).toContain("messages.adminSuccess: saved true, this computer false");
    expect(out).toContain("npm run save-settings");
    expect((await readFieldMap(env.DB)).messages.adminSuccess).toBe(true);
  });

  it("doesn't quietly put back a saved map that has gone missing", async () => {
    await run("save");
    await env.DB.prepare("DELETE FROM client_settings WHERE key = 'field_map'").run();
    const { out, writes } = await run("if-missing");
    expect(writes).toBe(0);
    expect(out).toContain("! The saved field map can't be used. It has gone missing.");
  });

  it("needs no field check choices: older copies have none", async () => {
    expect(await run("if-missing", { field_map: fieldMap, field_picks: undefined })).toMatchObject({ code: DONE, writes: 1 });
  });
});

describe("a stage's check, before it changes anything (--check)", () => {
  it("is quiet when nothing differs, even if the file leaves out a default", async () => {
    await run("save");
    const { messages: _, ...withoutDefaults } = fieldMap;
    expect(await run("check", { ...FILES, field_map: withoutDefaults })).toMatchObject({ code: DONE, writes: 0, out: "" });
  });

  it("names a changed field by what it feeds", async () => {
    await run("save");
    const fields = fieldMap.fields.map((f) => (f.eh === "jobTitle" ? { ...f, from: { customFieldId: 999 } } : f));
    const { code, out, writes } = await run("check", { ...FILES, field_map: { ...fieldMap, fields: [fields.at(-1), ...fields.slice(0, -1)] } });
    expect({ code, writes }).toEqual({ code: DIFFERS, writes: 0 });
    expect(out).toContain("fields.jobTitle.from.customFieldId: saved 25145108, this computer 999");
    expect(out.match(/fields\./g)).toHaveLength(1);
  });

  it("shows an answer newly marked as not synced, which is saved as null", async () => {
    const withOptions = (options: object) => ({ ...FILES, field_picks: { "Employee Status": { id: 1, options } } });
    await run("save", withOptions({ FullTime: "FullTime" }));
    const { code, out } = await run("check", withOptions({ FullTime: "FullTime", Volunteer: null }));
    expect(code).toBe(DIFFERS);
    expect(out).toContain("Employee Status.options.Volunteer: saved nothing, this computer null");
  });

  it("says so when this computer has only the placeholder", async () => {
    await run("save");
    const { code, out } = await run("check", { ...FILES, field_map: { ...fieldMap, client: "example" } });
    expect(code).toBe(DIFFERS);
    expect(out).toContain("this computer doesn't have a working one (clients/self/field-map.json)");
  });

  it("can't compare before there's a database", async () => {
    expect(await run("check", FILES, false)).toMatchObject({ code: NO_DATABASE, writes: 0 });
  });
});

describe("saving", () => {
  it("says what differs, then replaces it", async () => {
    await run("save");
    const { code, out } = await run("save", { ...FILES, field_map: changed });
    expect(code).toBe(DONE);
    expect(out.indexOf("saved true, this computer false")).toBeLessThan(out.indexOf("✓ Saved this computer's field map"));
    expect((await readFieldMap(env.DB)).messages.adminSuccess).toBe(false);
  });

  it("repairs a saved map that can't be used", async () => {
    await run("save");
    await env.DB.prepare("UPDATE client_settings SET value = '{' WHERE key = 'field_map'").run();
    await run("save");
    expect(await readFieldMap(env.DB)).toEqual(parseFieldMap(fieldMap));
  });

  it("keeps an apostrophe in a client's own wording", async () => {
    const map = { ...fieldMap, messages: { ...fieldMap.messages, automatedNote: "Don't reply; it's automated." } };
    await run("save", { field_map: map });
    expect((await readFieldMap(env.DB)).messages.automatedNote).toBe("Don't reply; it's automated.");
  });

  it.each([
    ["a field map with staff details in it", { field_map: { ...fieldMap, employees: [{ name: "Jane Doe" }] } }],
    ["leave types with staff details in them", { field_map: fieldMap, leave_types: { ...leaveTypes, people: ["Jane Doe"] } }],
    ["the placeholder", { field_map: { ...fieldMap, client: "example" } }],
    ["a file that isn't JSON", { field_map: "{" }],
  ])("refuses %s, and saves nothing", async (_, files) => {
    const { code, out } = await run("save", files);
    expect(code).toBe(FAILED);
    expect(out).toContain("Nothing was saved.");
    expect(await rows()).toEqual([]);
  });

  it("leaves out anything in the field check's choices that isn't one", async () => {
    await run("save", { field_map: fieldMap, field_picks: { BSB: { id: 42923223, note: "ask Jane Doe" } } });
    expect((await rows()).find((r) => r.key === "field_picks")!.value).toBe('{"BSB":{"id":42923223}}');
  });
});

describe("copying the saved settings to this computer (--to-files)", () => {
  it("writes the ones that differ, saying where the old file went", async () => {
    await run("save");
    const { code, written, out, writes } = await run("to-files", { ...FILES, field_map: changed });
    expect({ code, writes }).toEqual({ code: DONE, writes: 0 });
    expect(Object.keys(written)).toEqual([PATHS.field_map]);
    expect(JSON.parse(written[PATHS.field_map]!)).toEqual(fieldMap);
    expect(out).toContain("clients/self/field-map.json.old");
  });

  it("leaves the file alone when the saved one can't be used", async () => {
    await run("save");
    await env.DB.prepare("UPDATE client_settings SET value = '{' WHERE key = 'field_map'").run();
    expect((await run("to-files")).written).toEqual({});
  });
});
