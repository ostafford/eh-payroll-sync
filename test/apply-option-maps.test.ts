import { describe, it, expect } from "vitest";
import { applyOptionMaps } from "../scripts/lib/apply-option-maps.js";

const kept = () => ({
  client: "self",
  employmentHero: { businessId: "1", defaults: { paySchedule: "Weekly" } },
  fields: [
    { eh: "employmentType", from: { customFieldId: 60 }, transform: "dropdownValue", required: true, map: { FullTime: "FullTime" } },
    { eh: "gender", from: { customFieldId: 62 }, transform: "dropdownValue", map: { Male: "Male" } },
  ],
  rules: { taxDeclaration: { claimTaxFreeThreshold: { customFieldId: 61 } } },
});

describe("applyOptionMaps", () => {
  it("writes picked option maps into a kept field map by field ID, touching nothing else", () => {
    const { map, changed } = applyOptionMaps(kept(), {
      "Employee Status": { id: 60, options: { "Full-time": "FullTime", Volunteer: null } },
      "Claim tax-free threshold?": { id: 61, options: { "Yes, claim tax free threshold": "yes", No: "no", TBC: null } },
      Gender: { id: 62 },
    }, []);

    expect(changed).toEqual(["Employee Status", "Claim tax-free threshold?"]);
    expect(map.fields[0]!.map).toEqual({ "Full-time": "FullTime" });
    expect(map.fields[1]!.map).toEqual({ Male: "Male" });
    expect(map.rules.taxDeclaration.claimTaxFreeThreshold).toEqual({
      customFieldId: 61,
      options: { "Yes, claim tax free threshold": "yes", No: "no" },
    });
    expect(map.employmentHero).toEqual(kept().employmentHero);
  });

  it("writes the EH External ID pick into a kept map's identity, and a skip puts back the user id (#167)", () => {
    const fields = [{ customFieldId: 70, name: "Employee ID", type: "str" }];
    const picked = applyOptionMaps(kept(), { "EH External ID": { id: 70 } }, fields);
    expect(picked.changed).toEqual(["EH External ID"]);
    expect(picked.map).toMatchObject({ identity: { externalIdFrom: { customFieldId: 70, name: "Employee ID" } }, fields: kept().fields });

    expect(applyOptionMaps(picked.map, { "EH External ID": { id: 70 } }, fields).changed).toEqual([]);
    // Renamed in Connecteam: the map takes the new name.
    const renamed = applyOptionMaps(picked.map, { "EH External ID": { id: 70 } }, [{ ...fields[0]!, name: "Payroll Number" }]);
    expect((renamed.map as any).identity.externalIdFrom).toEqual({ customFieldId: 70, name: "Payroll Number" });
    const skipped = applyOptionMaps(picked.map, { "EH External ID": { skip: true } }, fields);
    expect(skipped.changed).toEqual(["EH External ID"]);
    expect((skipped.map as any).identity.externalIdFrom).toBe("userId");
    // Never asked: the map is left as it is.
    expect(applyOptionMaps(kept(), {}, [])).toEqual({ map: kept(), changed: [] });
  });

  it("writes the EH Employee ID hint kept at the field check, and never removes one (#228)", () => {
    const fields = [{ customFieldId: 70, name: "Employee ID", type: "str" }];
    const hinted = applyOptionMaps(kept(), { "EH External ID": { skip: true, hint: 70 } }, fields);
    expect(hinted.changed).toEqual(["EH External ID"]);
    expect((hinted.map as any).identity).toEqual({ ehEmployeeIdHint: { customFieldId: 70, name: "Employee ID" } }); // externalIdFrom left out: the user id by default
    expect(applyOptionMaps(hinted.map, { "EH External ID": { skip: true, hint: 70 } }, fields).changed).toEqual([]);
    // A skip without one leaves a hint already in the map (set by hand, RUNBOOK) alone.
    expect((applyOptionMaps(hinted.map, { "EH External ID": { skip: true } }, fields).map as any).identity.ehEmployeeIdHint).toEqual({
      customFieldId: 70,
      name: "Employee ID",
    });
  });

  it("reports nothing changed when the map already has them", () => {
    const picks = { "Employee Status": { id: 60, options: { FullTime: "FullTime" } } };
    expect(applyOptionMaps(kept(), picks, []).changed).toEqual([]);
  });

  it("leaves a field the map reads from a different field ID alone", () => {
    const { map, changed } = applyOptionMaps(kept(), { "Employee Status": { id: 99, options: { "Full-time": "FullTime" } } }, []);
    expect(changed).toEqual([]);
    expect(map.fields[0]!.map).toEqual({ FullTime: "FullTime" });
  });

  it("writes the answers to leave out into the kept map's rules.exclude, replacing that field's entry", () => {
    const map = { ...kept(), rules: { ...kept().rules, exclude: [{ customFieldId: 60, values: ["Old"] }, { customFieldId: 9, values: ["X"] }] } };
    const { map: out, changed } = applyOptionMaps(map, { "Employee Status": { id: 60, options: { "Full-time": "FullTime", Volunteer: null }, exclude: ["Volunteer"] } }, []);
    expect(out.rules.exclude).toEqual([{ customFieldId: 9, values: ["X"] }, { customFieldId: 60, values: ["Volunteer"] }]);
    expect(changed).toContain("Employee Status");
  });
});
