import { describe, it, expect } from "vitest";
import { checkFields, renderFieldCheck, summarise } from "../scripts/lib/field-check.js";
import { DEMO_CUSTOM_FIELDS } from "./fixtures/demo-custom-fields.js";

// Raw `GET /users/v1/custom-fields` rows for the demo account: the fixture's
// definitions plus the options and permissions the check reads.
const OPTIONS: Record<string, string[]> = {
  Gender: ["Male", "Female", "Other"],
  State: ["QLD", "NSW", "VIC", "ACT", "TAS", "SA", "WA", "NT", "INTERNATIONAL"],
  "Employee Status": ["FullTime", "Casual", "PartTime", "LabourHire"],
  "Claim tax-free threshold?": ["Yes", "No"],
  "Australian resident for tax purposes?": ["Yes", "No"],
  "Have a HELP/STSL study debt?": ["Yes", "No"],
};
// Without its "Employee ID", a candidate for the EH External ID row (#167,
// #228): those tests add it back.
const demoRaw = () =>
  DEMO_CUSTOM_FIELDS.filter((f) => f.name !== "Employee ID").map((f) => ({
    id: f.customFieldId,
    name: f.name,
    type: f.type,
    isEditableForUsers: f.name !== "EH Pay Rate Template",
    dropdownOptions: (OPTIONS[f.name] ?? []).map((value) => ({ value, isDeleted: false })),
  }));

const without = (name: string) => demoRaw().filter((f) => f.name !== name);
const replace = (name: string, over: object) => demoRaw().map((f) => (f.name === name ? { ...f, ...over } : f));
const row = (rows: ReturnType<typeof checkFields>, name: string) => rows.find((r) => r.name === name)!;

describe("checkFields", () => {
  it("passes the demo account: everything found but the optional hours field it doesn't have", () => {
    const rows = checkFields(demoRaw());
    expect(rows.filter((r) => r.result.status !== "found").map((r) => r.name)).toEqual(["EH External ID", "Standard hours per week"]);
    expect(row(rows, "EH External ID").result.status).toBe("userId");
    expect(summarise(rows)).toEqual({ ok: 29, blocking: 0, warnings: 0, skipped: 1, toCreate: 0 });
  });

  it("a missing required field blocks; a missing recommended one only warns", () => {
    const rows = checkFields(without("TFN").filter((f) => f.name !== "Suburb"));
    expect(row(rows, "TFN")).toMatchObject({ level: "required", blocking: true, result: { status: "missing" } });
    expect(row(rows, "Suburb")).toMatchObject({ level: "recommended", blocking: false, result: { status: "missing" } });
    expect(summarise(rows)).toEqual({ ok: 27, blocking: 1, warnings: 1, skipped: 1, toCreate: 0 });
  });

  it("flags a wrong type, and blocks when the field is required", () => {
    const rows = checkFields(replace("Birthday", { type: "str" }));
    expect(row(rows, "Birthday")).toMatchObject({ blocking: true, result: { status: "wrongType", got: "str", want: "birthday" } });
  });

  it("accepts a date field where a birthday is expected (same DD/MM/YYYY value)", () => {
    expect(row(checkFields(replace("Birthday", { type: "date" })), "Birthday").result.status).toBe("found");
  });

  it("flags dropdown options EH won't recognise, blocking on a required field", () => {
    const rows = checkFields(
      replace("Employee Status", { dropdownOptions: ["Full time", "Casual"].map((value) => ({ value, isDeleted: false })) }),
    );
    expect(row(rows, "Employee Status")).toMatchObject({ blocking: true, result: { status: "options", unknown: ["Full time"], absent: [] } });
  });

  it("ignores deleted options", () => {
    const opts = [...OPTIONS.Gender!.map((value) => ({ value, isDeleted: false })), { value: "Prefer not to say", isDeleted: true }];
    expect(row(checkFields(replace("Gender", { dropdownOptions: opts })), "Gender").result.status).toBe("found");
  });

  it("a Yes/No question needs both answers", () => {
    const rows = checkFields(replace("Claim tax-free threshold?", { dropdownOptions: [{ value: "Yes", isDeleted: false }] }));
    expect(row(rows, "Claim tax-free threshold?").result).toEqual({ status: "options", unknown: [], absent: ["No"] });
  });

  it("compares Yes/No answers the way the sync reads them: any case", () => {
    const opts = ["yes", "NO"].map((value) => ({ value, isDeleted: false }));
    expect(row(checkFields(replace("Claim tax-free threshold?", { dropdownOptions: opts })), "Claim tax-free threshold?").result.status).toBe(
      "found",
    );
  });

  it("names Connecteam's types the way its UI does", () => {
    const out = renderFieldCheck(checkFields(replace("Birthday", { type: "str" })), { color: false });
    expect(out.replace(/\n {8}(?![\[WF])/g, " ")).toContain('"Birthday" is a text field; the sync needs a birthday field');
  });

  it("checks the new field, not an '(OLD)' one of the wrong type listed first (renamed-fields setup)", () => {
    const old = { id: 1, name: "Emergency Contact Number (OLD)", type: "phone", isEditableForUsers: true, dropdownOptions: [] };
    const rows = checkFields([old, ...demoRaw()]);
    expect(row(rows, "Emergency Contact Number")).toMatchObject({ field: { id: 42708537 }, result: { status: "found" } });
  });

  it("asks when two current fields match, and blocks if the field is required", () => {
    const second = { id: 7, name: "Tax File Number", type: "str", isEditableForUsers: true, dropdownOptions: [] };
    const rows = checkFields([...demoRaw(), second]);
    expect(row(rows, "TFN")).toMatchObject({
      blocking: true,
      result: { status: "ambiguous", candidates: [{ id: 42923222, name: "TFN" }, { id: 7, name: "Tax File Number" }] },
    });
    expect(row(rows, "TFN").field).toBeUndefined();
  });

  it("reads a picked field the name pattern misses (a reworded HELP question)", () => {
    const help = "Higher Education Loan Program (HELP), Student Startup Loan (SSL), Trade Support Loan?";
    const raw = replace("Have a HELP/STSL study debt?", { name: help });
    expect(row(checkFields(raw), "Have a HELP/STSL study debt?").result.status).toBe("missing");

    const rows = checkFields(raw, { "Have a HELP/STSL study debt?": { id: 42923316 } });
    expect(row(rows, "Have a HELP/STSL study debt?")).toMatchObject({ field: { id: 42923316, name: help }, result: { status: "found" } });
  });

  it("reports a picked field that was since deleted, and blocks if required", () => {
    const rows = checkFields(demoRaw(), { TFN: { id: 99 } });
    expect(row(rows, "TFN")).toMatchObject({ blocking: true, result: { status: "stalePick", id: 99 } });
  });

  it("a skipped recommended field is neither missing nor a warning", () => {
    const rows = checkFields(without("Suburb"), { Suburb: { skip: true } });
    expect(row(rows, "Suburb")).toMatchObject({ blocking: false, result: { status: "skipped" } });
    expect(summarise(rows)).toEqual({ ok: 28, blocking: 0, warnings: 0, skipped: 2, toCreate: 0 });
    expect(renderFieldCheck(rows, { color: false }).trim().split("\n").at(-1)).toBe(
      "28 ok · 0 required to fix · 0 to check · 2 not used",
    );
  });

  describe("EH External ID: a client's own External IDs (#167, ADR-0011, #228)", () => {
    const text = { id: 910034, name: "Employee ID", type: "str", isEditableForUsers: false, dropdownOptions: [] };
    const plainRow = (rows: ReturnType<typeof checkFields>) =>
      renderFieldCheck(rows, { color: false }).split("\n").find((l) => l.includes("EH External ID"))!;

    it("starts from the Connecteam User ID: nothing to fix, and shown as the default", () => {
      const rows = checkFields(demoRaw());
      expect(row(rows, "EH External ID")).toMatchObject({ level: "optional", blocking: false, result: { status: "userId" } });
      expect(plainRow(rows)).toMatch(/\[ok\] EH External ID\s+\(Connecteam User ID\)\s+default$/);
      expect(row(checkFields(demoRaw(), { "EH External ID": { skip: true } }), "EH External ID").result).toEqual({ status: "userId" });
    });

    it("shows a kept EH Employee ID hint, and warns once its field is deleted", () => {
      const kept = checkFields([...demoRaw(), text], { "EH External ID": { skip: true, hint: 910034 } });
      expect(row(kept, "EH External ID").result).toEqual({ status: "userId", hint: { id: 910034, name: "Employee ID" } });
      expect(plainRow(kept)).toMatch(/\[ok\] EH External ID\s+\(Connecteam User ID\)\s+default; hint "Employee ID"$/);

      const gone = checkFields(demoRaw(), { "EH External ID": { skip: true, hint: 910034 } });
      expect(row(gone, "EH External ID")).toMatchObject({ blocking: false, result: { status: "userId", hint: { id: 910034 } } });
      expect(plainRow(gone)).toMatch(/\[!\] EH External ID\s+\(Connecteam User ID\)\s+hint field deleted$/);
      expect(summarise(gone).warnings).toBe(1);
    });

    it.each([
      { from: "their Connecteam User ID", picks: {}, shown: /\[ok\] EH External ID\s+\(Connecteam User ID\)\s+default$/ },
      { from: "a copied field", picks: { "EH External ID": { id: 910034 } }, shown: /\[ok\] EH External ID\s+"Employee ID"\s+confirmed$/ },
    ])("sits in its own block above every other field, saying it's how people are matched ($from) (#259)", ({ picks, shown }) => {
      const out = renderFieldCheck(checkFields([...demoRaw(), text], picks), { color: false, numbered: true });
      const lines = out.split("\n");
      const title = lines.findIndex((l) => l.includes("how each person is matched between the two systems"));
      expect(title).toBeGreaterThan(-1);
      expect(lines[title + 1]).toMatch(shown);
      expect(title + 1).toBeLessThan(lines.indexOf("Identity"));
      expect(lines.filter((l) => l.includes("] EH External ID"))).toHaveLength(1);
      // Its number still picks it, and no other row's number moves.
      expect(lines[title + 1]).toMatch(/^ +5\) /);
      expect(lines.find((l) => l.includes("] Legal First Name"))).toMatch(/^ +1\) /);
      expect(lines.find((l) => l.includes("] Street Address"))).toMatch(/^ +6\) /);
    });

    it("keeps why and how to fix it inside the block when the picked field was deleted (#259)", () => {
      const out = renderFieldCheck(checkFields(demoRaw(), { "EH External ID": { id: 910034 } }), { color: false });
      expect(out.indexOf("no longer exists in Connecteam")).toBeGreaterThan(-1);
      expect(out.indexOf("no longer exists in Connecteam")).toBeLessThan(out.indexOf("\nIdentity\n"));
    });

    it("accepts a picked text field", () => {
      const rows = checkFields([...demoRaw(), text], { "EH External ID": { id: 910034 } });
      expect(row(rows, "EH External ID")).toMatchObject({ blocking: false, field: { id: 910034 }, result: { status: "found" } });
    });

    it("blocks a number field, which can drop leading zeros", () => {
      const rows = checkFields([...demoRaw(), { ...text, type: "number" }], { "EH External ID": { id: 910034 } });
      expect(row(rows, "EH External ID")).toMatchObject({ blocking: true, result: { status: "wrongType", got: "number", want: "str" } });
      expect(renderFieldCheck(rows, { color: false }).replace(/\n {8}(?![\[WF])/g, " ")).toContain("leading zeros");
    });

    it("blocks a picked field that was since deleted: everyone would quietly fall back to the user id", () => {
      const rows = checkFields(demoRaw(), { "EH External ID": { id: 910034 } });
      expect(row(rows, "EH External ID")).toMatchObject({ blocking: true, result: { status: "stalePick", id: 910034 } });
    });

    it("never takes or suggests a field by name, even \"External ID\" or an ID-like one", () => {
      for (const name of ["Employee ID", "External ID", "Payroll ID"]) {
        const rows = checkFields([...demoRaw(), { ...text, name }]);
        expect(row(rows, "EH External ID")).toMatchObject({ blocking: false, result: { status: "userId" } });
        expect(row(rows, "EH External ID").field).toBeUndefined();
      }
    });
  });

  describe("with the client's options mapped (#112)", () => {
    const status = ["Full-time", "Part-time", "Casual", "Volunteer", "Contractor"];
    const raw = replace("Employee Status", { dropdownOptions: status.map((value) => ({ value, isDeleted: false })) });
    const mapped = { "Full-time": "FullTime", "Part-time": "PartTime", Casual: "Casual", Volunteer: null, Contractor: null };

    it("every option mapped or marked not synced: found", () => {
      const rows = checkFields(raw, { "Employee Status": { id: 42920839, options: mapped } });
      expect(row(rows, "Employee Status").result.status).toBe("found");
    });

    it("an option left unmapped on a required field blocks", () => {
      const { Contractor: _, ...partial } = mapped;
      const rows = checkFields(raw, { "Employee Status": { id: 42920839, options: partial } });
      expect(row(rows, "Employee Status")).toMatchObject({ blocking: true, result: { status: "options", unknown: ["Contractor"], absent: [] } });
    });

    it("a Yes/No question still needs an answer for both Yes and No", () => {
      const opts = ["Yes, claim tax free threshold", "N/A", "TBC"].map((value) => ({ value, isDeleted: false }));
      const rows = checkFields(replace("Claim tax-free threshold?", { dropdownOptions: opts }), {
        "Claim tax-free threshold?": { id: 42923276, options: { "Yes, claim tax free threshold": "yes", "N/A": null, TBC: null } },
      });
      expect(row(rows, "Claim tax-free threshold?").result).toEqual({ status: "options", unknown: [], absent: ["No"] });
    });
  });

  describe("Standard hours per week: optional, never created (#118)", () => {
    it("missing is shown as not used, not a warning", () => {
      expect(row(checkFields(demoRaw()), "Standard hours per week")).toMatchObject({
        level: "optional",
        blocking: false,
        result: { status: "missing" },
      });
    });

    it("a number-type field counts as found", () => {
      const hours = { id: 70, name: "Contracted hours", type: "number", isEditableForUsers: false, dropdownOptions: [] };
      const rows = checkFields([...demoRaw(), hours], { "Standard hours per week": { id: 70 } });
      expect(row(rows, "Standard hours per week")).toMatchObject({ field: { id: 70 }, result: { status: "found" } });
    });
  });

  describe("number-type fields (#116)", () => {
    it.each(["Postcode", "BSB"])("accepts a number-type %s: the sync restores its leading zeros", (name) => {
      expect(row(checkFields(replace(name, { type: "number" })), name).result.status).toBe("found");
    });

    it.each(["TFN", "Account Number"])("rejects a number-type %s, saying why", (name) => {
      const rows = checkFields(replace(name, { type: "number" }));
      expect(row(rows, name).result).toEqual({ status: "wrongType", got: "number", want: "str" });
      const out = renderFieldCheck(rows, { color: false }).replace(/\n {8}(?![\[WF])/g, " ");
      expect(out).toMatch(/leading zeros/);
    });

    it("gives the leading-zeros reason only for a number field", () => {
      const out = renderFieldCheck(checkFields(replace("TFN", { type: "date" })), { color: false });
      expect(out).not.toMatch(/leading zeros/);
    });
  });

  it("a profile pick for a legal-name field counts as found, naming the profile field", () => {
    const rows = checkFields(without("Legal First Name"), { "Legal First Name": { profile: true } });
    expect(row(rows, "Legal First Name")).toMatchObject({ blocking: false, result: { status: "found" }, profile: "First name" });
    expect(renderFieldCheck(rows, { color: false })).toMatch(/Legal First Name\s+profile "First name"\s+profile name/);
  });

  describe("tax answers that don't say Yes or No, sent as Yes or No", () => {
    const opts = ["Yes, claim tax free threshold", "No", "N/A", "TBC"].map((value) => ({ value, isDeleted: false }));
    const raw = () => replace("Claim tax-free threshold?", { dropdownOptions: opts });
    const pick = (options: Record<string, string | null>) => ({ "Claim tax-free threshold?": { id: 42923276, options } });

    it("is a warning to check, not a block, naming each guessed answer", () => {
      const rows = checkFields(raw(), pick({ "Yes, claim tax free threshold": "yes", No: "no", "N/A": "no", TBC: "no" }));
      expect(row(rows, "Claim tax-free threshold?")).toMatchObject({
        blocking: false,
        result: { status: "taxGuess", guesses: [{ option: "N/A", sent: "no" }, { option: "TBC", sent: "no" }] },
      });
      const out = renderFieldCheck(rows, { color: false });
      expect(out).toMatch(/\[!\] Claim tax-free threshold\?\s+"Claim tax-free threshold\?"\s+2 answers to check/);
      expect(out.replace(/\n {8}(?![\[WF])/g, " ")).toMatch(/Why: "N\/A" and "TBC" are sent as "No"/);
      expect(out.trim().split("\n").at(-1)).toMatch(/· 1 to check/);
    });

    it("plain Yes / No mappings and Not synced are fine", () => {
      const rows = checkFields(raw(), pick({ "Yes, claim tax free threshold": "yes", No: "no", "N/A": null, TBC: null }));
      expect(row(rows, "Claim tax-free threshold?").result.status).toBe("found");
    });

    it("an answer sent as the opposite of what it says is a guess too", () => {
      const rows = checkFields(raw(), pick({ "Yes, claim tax free threshold": "no", No: "yes", "N/A": null, TBC: null }));
      expect(row(rows, "Claim tax-free threshold?").result).toEqual({
        status: "taxGuess",
        guesses: [
          { option: "Yes, claim tax free threshold", sent: "no" },
          { option: "No", sent: "yes" },
        ],
      });
    });
  });

  it("warns when employees can edit the award field", () => {
    const rows = checkFields(replace("EH Pay Rate Template", { isEditableForUsers: true }));
    expect(row(rows, "EH Pay Rate Template")).toMatchObject({ level: "admin", blocking: false, result: { status: "userEditable" } });
  });

  it("treats a missing award field as a warning, not a block", () => {
    expect(row(checkFields(without("EH Pay Rate Template")), "EH Pay Rate Template")).toMatchObject({
      blocking: false,
      result: { status: "missing" },
    });
  });
});

describe("renderFieldCheck: the combined table", () => {
  const rows = checkFields(without("TFN"));
  const plain = (r = rows, o: object = {}) => renderFieldCheck(r, { color: false, ...o });
  const line = (out: string, name: string) => out.split("\n").find((l) => new RegExp(`\\s${name}\\s`).test(l))!;

  it("heads the columns and groups rows by area", () => {
    const out = plain();
    expect(out).toMatch(/Employment Hero needs\s+Your Connecteam field\s+Status/);
    for (const g of ["Identity", "Address", "Tax", "Bank", "Super", "Award"]) expect(out).toContain(`\n${g}\n`);
  });

  it("says how each field was found, or what's wrong, in the status column", () => {
    const raw = [
      ...demoRaw().filter((f) => !["Suburb", "Gender", "BSB"].includes(f.name)),
      { id: 7, name: "Tax File Number", type: "str", isEditableForUsers: true, dropdownOptions: [] },
    ];
    const picks = {
      "Legal Surname": { profile: true },
      Title: { id: 25145108 },
      Suburb: { skip: true },
      BSB: { create: true },
    } as const;
    const out = plain(checkFields(raw, picks));
    expect(line(out, "Legal First Name")).toMatch(/\[ok\] Legal First Name\s+"Legal First Name"\s+matched by name$/);
    expect(line(out, "Title")).toMatch(/"Title"\s+confirmed$/);
    expect(line(out, "Legal Surname")).toMatch(/profile "Last name"\s+profile name$/);
    expect(line(out, "Suburb")).toMatch(/\[-\] Suburb\s+\(skipped\)\s+skipped$/);
    expect(line(out, "BSB")).toMatch(/\(new field to create\)\s+to be created$/);
    expect(line(out, "Gender")).toMatch(/\[!\] Gender\s+\(none found\)\s+missing$/);
    expect(line(out, "TFN")).toMatch(/\[x\] TFN\s+\(2 fields match\)\s+more than one match$/);
    expect(line(out, "Standard hours per week")).toMatch(/\[-\] .*\(none found\)\s+not used$/);
  });

  it("numbers the fields you can change (not the award row), and marks your changes", () => {
    const out = plain(rows, { numbered: true, explain: false, changed: new Set(["Suburb"]) });
    expect(out).toMatch(/\n {3}1\) \[ok\] Legal First Name/);
    expect(line(out, "Suburb")).toMatch(/^\s+7\) .*"Suburb"\s+changed$/);
    expect(line(out, "EH Pay Rate Template")).not.toMatch(/\d\)/);
  });

  it("explains each problem in check-only mode, and not when asked not to", () => {
    const unwrapped = plain().replace(/\n {8}(?![\[WF])/g, " ");
    expect(unwrapped).toMatch(/Why: .*Correction message/);
    expect(unwrapped).toMatch(/Fix: .*npm run create-fields/);
    expect(plain(rows, { explain: false })).not.toContain("Why:");
  });

  it("ends with a summary", () => {
    expect(plain().trim().split("\n").at(-1)).toBe("28 ok · 1 required to fix · 0 to check · 1 not used");
  });

  it("fits a 100-column terminal, numbered or not", () => {
    const raw = replace("Have a HELP/STSL study debt?", {
      name: "Higher Education Loan Program (HELP), Student Startup Loan (SSL), Trade Support Loan?",
    });
    const help = { "Have a HELP/STSL study debt?": { id: 42923316 } };
    for (const o of [{}, { numbered: true }]) {
      for (const l of plain(checkFields(raw, help), o).split("\n")) expect(l.length).toBeLessThanOrEqual(100);
    }
  });

  it("colours Employment Hero purple, Connecteam cyan, and each status, only when asked", () => {
    expect(plain()).not.toContain("\u001b[");
    const out = renderFieldCheck(rows, { color: true, changed: new Set(["Suburb"]) });
    expect(out).toContain("\u001b[35mLegal First Name");
    expect(out).toContain('\u001b[36m"Legal First Name"');
    expect(out).toContain("\u001b[32m✓");
    expect(out).toContain("\u001b[31m✗");
    expect(out).toContain("\u001b[33mchanged");
  });
});
