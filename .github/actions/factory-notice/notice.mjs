/**
 * Tells the project's inbox pull request that a person is needed. No AI, no
 * packages. Only numbers and commit ids go into the comment: titles, bodies
 * and branch names can be written by others, and Claude reads what's posted.
 */
import { readFileSync } from "node:fs";

const FAILED = ["failure", "timed_out", "startup_failure", "action_required"];
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"];
const STUCK = /(^|\n)\W*stuck\W*:/i;

const input = (name) => process.env[`INPUT_${name.toUpperCase()}`];
const repo = process.env.GITHUB_REPOSITORY;

async function github(path, body) {
  const answer = await fetch(`${process.env.GITHUB_API_URL}/repos/${repo}${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${input("token")}`, accept: "application/vnd.github+json" },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!answer.ok) throw new Error(`GitHub answered ${answer.status}`);
  return answer.json();
}

function number(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("The event has no usable number");
  return value;
}

function commit(value) {
  if (!/^[0-9a-f]{40,64}$/.test(value)) throw new Error("The event has no usable commit");
  return value.slice(0, 7);
}

const saysStuck = (c) => TRUSTED.includes(c.author_association) && STUCK.test(c.body ?? "");
const canBeStuck = (issue) => !issue.pull_request && issue.state === "open";

async function hasStuckComment(issue) {
  for (let page = 1; ; page++) {
    const comments = await github(`/issues/${issue}/comments?per_page=100&page=${page}`);
    if (comments.some(saysStuck)) return true;
    if (comments.length < 100) return false;
  }
}

/** The lines to send for this event, or none when nobody needs to know. */
async function news(name, event) {
  if (name === "pull_request") {
    if (!["opened", "reopened"].includes(event.action)) return [];
    if (event.pull_request.head.repo?.full_name !== repo) return [];
    return [`Pull request #${number(event.pull_request.number)} opened.`];
  }
  if (name === "workflow_run") {
    const run = event.workflow_run;
    if (!FAILED.includes(run.conclusion) || run.event !== "pull_request") return [];
    if (run.head_repository?.full_name !== repo) return [];
    return run.pull_requests.map(
      (pr) => `Tests failed on pull request #${number(pr.number)}, commit ${commit(run.head_sha)}.`,
    );
  }
  // Two events, so a stuck ticket shows whether its label or its comment comes last.
  if (name === "issues") {
    const { issue, label } = event;
    if (event.action !== "labeled" || label?.name !== input("stuck-label") || !canBeStuck(issue)) return [];
    return (await hasStuckComment(number(issue.number))) ? [`Ticket #${issue.number} is stuck.`] : [];
  }
  if (name === "issue_comment") {
    const { issue, comment } = event;
    if (event.action !== "created" || !saysStuck(comment) || !canBeStuck(issue)) return [];
    if (!issue.labels.some((label) => label.name === input("stuck-label"))) return [];
    return [`Ticket #${number(issue.number)} is stuck.`];
  }
  return [];
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const lines = await news(process.env.GITHUB_EVENT_NAME, event);
  if (!lines.length) return console.log("Nothing to send.");

  const branch = input("inbox-branch");
  const head = encodeURIComponent(`${repo.split("/")[0]}:${branch}`);
  const [inbox] = await github(`/pulls?state=open&head=${head}`);
  if (!inbox) return console.log(`No open pull request from ${branch}, so nothing was sent.`);
  for (const body of lines) await github(`/issues/${number(inbox.number)}/comments`, { body });
  console.log(`Sent to #${inbox.number}: ${lines.join(" ")}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
