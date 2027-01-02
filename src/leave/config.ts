/**
 * This deployment's Leave type mapping: the one saved in D1, or the one bundled
 * into the Worker until then, like the field map (ADR-0019). Git ignores the file; npm install copies in a placeholder, and the tests
 * swap in test/fixtures/leave-types.json (vitest.config.ts).
 */
import file from "../../clients/self/leave-types.json";
import { SavedSettingError, readSavedSetting, type SettingsDb } from "../settings/saved.js";
import { readLeaveTypes, type LeaveType } from "./leave-types.js";

/** The mapping itself is at fault, so trying again won't help. */
export class LeaveTypesError extends Error {
  constructor(problem: string) {
    super(`The Leave type mapping can't be used. ${problem}`);
    this.name = "LeaveTypesError";
  }
}

/** The mapping leave runs on. Throws {@link LeaveTypesError}, or anything else when D1 couldn't be read. */
export async function readLeaveMapping(db: SettingsDb): Promise<LeaveType[]> {
  let saved: unknown;
  try {
    saved = await readSavedSetting(db, "leave_types");
  } catch (error) {
    if (error instanceof SavedSettingError) throw new LeaveTypesError(error.message);
    throw error;
  }
  return saved === undefined ? loadLeaveTypes() : loadLeaveTypes(saved);
}

/** Only call this when leave isn't off: the file is a placeholder until a client sets leave up. */
export function loadLeaveTypes(contents: unknown = file): LeaveType[] {
  const { types, problems } = readLeaveTypes(contents);
  if (problems.length > 0) throw new LeaveTypesError(problems.join(" "));
  return types;
}
