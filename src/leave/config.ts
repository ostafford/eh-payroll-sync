/**
 * This deployment's Leave type mapping, bundled into the Worker like the field
 * map. Git ignores the file; npm install copies in a placeholder, and the tests
 * swap in test/fixtures/leave-types.json (vitest.config.ts).
 */
import file from "../../clients/self/leave-types.json";
import { readLeaveTypes, type LeaveType } from "./leave-types.js";

/** Only call this when leave isn't off: the file is a placeholder until a client sets leave up. */
export function loadLeaveTypes(contents: unknown = file): LeaveType[] {
  const { types, problems } = readLeaveTypes(contents);
  if (problems.length > 0) throw new Error(`The Leave type mapping can't be used. ${problems.join(" ")}`);
  return types;
}
