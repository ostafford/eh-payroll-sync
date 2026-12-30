/**
 * The guard that leaves merging to a person: .claude/hooks/no-merge.mjs, run
 * the way Claude Code runs it, with a command as JSON on stdin. The commands
 * here are only read by the guard. None of them runs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const settings = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));

let onMain: string;
let onBranch: string;

function repoOn(branch: string): string {
  const dir = mkdtempSync(join(tmpdir(), "no-merge-"));
  spawnSync("git", ["init", "-q", "-b", branch, dir]);
  return dir;
}

beforeAll(() => {
  onMain = repoOn("main");
  onBranch = repoOn("claude/some-ticket");
});
afterAll(() => {
  for (const dir of [onMain, onBranch]) rmSync(dir, { recursive: true, force: true });
});

function guard(command: string, cwd = onBranch) {
  const { command: program, args } = settings.hooks.PreToolUse[0].hooks[0];
  const run = spawnSync(
    program,
    args.map((arg: string) => arg.replace("${CLAUDE_PROJECT_DIR}", root)),
    { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd }), encoding: "utf8" },
  );
  return { status: run.status, message: run.stderr };
}

const api = "repos/ostafford/eh-payroll-sync";

describe("blocked", () => {
  it.each([
    // Merging a pull request
    "gh pr merge 154",
    "gh pr merge --squash --auto 154",
    "gh -R ostafford/eh-payroll-sync pr merge 154",
    "GH_TOKEN=x gh pr merge 154",
    "npm test && gh pr merge 154",
    "if npm test; then gh pr merge 154; fi",
    `gh api -X PUT ${api}/pulls/154/merge`,
    `gh api --method PUT /${api}/pulls/154/merge -f merge_method=squash`,
    `gh api ${api}/pulls/154/merge --method=put`,
    `gh api "${api}/pulls/$PR/merge" -XPUT`,
    `URL=${api}/pulls/154/merge; gh api -X PUT "$URL"`,
    `for n in 154 155; do gh api -X PUT ${api}/pulls/$n/merge; done`,
    `echo 154 | xargs -I{} gh api -X PUT ${api}/pulls/{}/merge`,
    `result=$(gh api -X PUT ${api}/pulls/154/merge)`,
    `echo "$(gh api -X PUT ${api}/pulls/154/merge)"`,
    `gh api \\\n  -X PUT \\\n  ${api}/pulls/154/merge`,
    `curl -sX PUT https://api.github.com/${api}/pulls/154/merge`,
    `curl --request PUT -H "Authorization: Bearer $GH_TOKEN" "https://api.github.com/${api}/pulls/154/merge"`,
    `bash -c "gh pr merge 154"`,
    `bash <<'EOF'\ngh pr merge 154\nEOF`,
    `python3 -c "import requests; requests.put('https://api.github.com/${api}/pulls/154/merge')"`,
    `node <<'EOF'\nawait octokit.rest.pulls.merge({ pull_number: 154 });\nEOF`,
    `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`,
    // Auto-merge
    `gh api -X PUT ${api}/pulls/154/ccr/auto_merge -f merge_method=squash`,
    `gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: "x"}) { clientMutationId } }'`,
    // Putting work on main without the pull request
    "git push origin main",
    "git push -u origin main",
    "git push origin HEAD:main",
    "git push origin claude/some-ticket:refs/heads/main",
    "git push --force origin +main",
    "git push origin claude/some-ticket main",
    "git push origin --delete main",
    "git push --all",
    "git push --mirror origin",
    "git -C . push origin main 2>&1 | tail -3",
    "B=main; git push origin $B",
    "git checkout main && git merge claude/some-ticket && git push",
    "git switch main; git push origin HEAD",
    `gh api ${api}/merges -f base=main -f head=claude/some-ticket`,
    `gh api -X PATCH ${api}/git/refs/heads/main -f sha=abc`,
    // The GitHub rules that protect main
    `gh api -X DELETE ${api}/rulesets/1`,
    `gh api -X PUT ${api}/rulesets/1 -f enforcement=disabled`,
    `gh api -X DELETE ${api}/branches/main/protection`,
  ])("%s", (command) => {
    const { status, message } = guard(command);
    expect(message).toMatch(/^Blocked: /);
    expect(status).toBe(2);
  });

  it.each(["git push", "git push origin", "git push origin HEAD", "git push -u origin $(git branch --show-current)"])(
    "%s, while on main",
    (command) => expect(guard(command, onMain).status).toBe(2),
  );
});

describe("let through", () => {
  it.each([
    // Branches, commits and pushes
    "git checkout -b claude/some-ticket origin/main",
    "git fetch origin main",
    "git merge origin/main",
    "git pull origin main",
    "git rebase origin/main",
    `git commit -m "Stop agents running gh pr merge or git push origin main"`,
    `git commit -F - <<'EOF'\nDon't run gh pr merge\n\ngit push origin main\nEOF`,
    "git push",
    "git push -u origin claude/some-ticket",
    "git push origin HEAD",
    "git push -u origin $(git branch --show-current)",
    "git push origin main:claude/copy-of-main",
    "git push origin claude/fix-main",
    "git checkout main && git pull && git checkout -b claude/next && git push -u origin claude/next",
    // Pull requests and issues
    `gh pr create --base main --title "merge" --body "Then gh pr merge it"`,
    "gh pr view 154",
    `gh api ${api}/pulls -f title="Merge guard" -f head=claude/x -f base=main -f body="Blocks PUT /pulls/1/merge"`,
    `gh api ${api}/pulls --input - <<'EOF'\n{"base":"main","body":"gh api -X PUT ${api}/pulls/1/merge"}\nEOF`,
    `gh api -X PATCH ${api}/pulls/154 -f body=updated`,
    `gh api -X PUT ${api}/pulls/154/ccr/ready_for_review`,
    `gh api -X POST ${api}/issues/154/comments -f body="git push origin main"`,
    // Reading GitHub
    `gh api ${api}/pulls/154/merge`,
    `gh api ${api}/pulls/154 --jq .merged`,
    `gh api ${api}/rulesets`,
    `gh api "${api}/pulls?state=closed&base=main"`,
    // Merging main into a branch on GitHub
    `gh api ${api}/merges -f base=claude/some-ticket -f head=main`,
    // Everyday work, and the owner's own deploys
    "npm test 2>&1 | tail -20",
    "npm run typecheck && npm run db:migrate && npm run deploy",
    `grep -rn "gh pr merge" docs`,
    `cat > notes.md <<EOF\ngit push origin main\nEOF`,
    `python3 -c "print('git push origin main')"`,
    "ls 'an unclosed quote",
    "",
  ])("%s", (command) => {
    const { status, message } = guard(command);
    expect(message).toBe("");
    expect(status).toBe(0);
  });
});

it("covers every tool that runs shell commands, and blocks them if the guard itself breaks", () => {
  const [entry] = settings.hooks.PreToolUse;
  expect(entry.matcher.split("|")).toEqual(["Bash", "PowerShell", "Monitor"]);
  expect(entry.hooks[0].onFailure).toBe("block");
});

it("takes GitHub's own merge tools away, whatever the connector is called", () => {
  const denied = (settings.permissions.deny as string[]).map((rule) => new RegExp(`^${rule.replaceAll("*", ".*")}$`));
  const isDenied = (tool: string) => denied.some((rule) => rule.test(tool));
  for (const tool of ["mcp__github__merge_pull_request", "mcp__my_connector__merge_pull_request", "mcp__github__enable_pr_auto_merge"])
    expect(isDenied(tool), tool).toBe(true);
  for (const tool of ["mcp__github__create_pull_request", "mcp__github__pull_request_read", "mcp__github__update_pull_request_branch"])
    expect(isDenied(tool), tool).toBe(false);
});
