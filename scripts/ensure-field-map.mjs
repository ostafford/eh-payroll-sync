// postinstall: the Worker imports clients/self/field-map.json and
// clients/self/leave-types.json, which git ignores (they are this deployment's
// own data), so a fresh clone gets the _example placeholders to build and
// typecheck with. Never overwrites a file that is there. A deploy refuses the
// placeholder field map, and the placeholder leave types when leave isn't off
// (scripts/deploy-config.ts).
import { constants, copyFileSync, existsSync, mkdirSync } from "node:fs";

const files = {
  "field-map.json": "npm run discover replaces it",
  "leave-types.json": "only needed for leave balances, see docs/RUNBOOK.md",
};

for (const [name, note] of Object.entries(files)) {
  const file = `clients/self/${name}`;
  if (existsSync(file)) continue;
  mkdirSync("clients/self", { recursive: true });
  copyFileSync(`clients/_example/${name}`, file, constants.COPYFILE_EXCL);
  console.log(`${file} not found - copied in the _example placeholder (${note}).`);
}
