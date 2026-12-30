/**
 * The notice hears about failed tests by the tests workflow's name. With a name
 * no workflow has, GitHub reports nothing wrong and the notice stays silent.
 */
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";

const workflow = (file: string) =>
  readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8");

it("listens to the workflow that runs the tests", () => {
  const listensTo = /workflow_run:\s+workflows: \[(.+)\]/.exec(workflow("factory-notice.yml"))?.[1];
  const testsWorkflow = /^name: (.+)$/m.exec(workflow("ci.yml"))?.[1];
  expect(listensTo).toBeDefined();
  expect(listensTo).toBe(testsWorkflow);
});
