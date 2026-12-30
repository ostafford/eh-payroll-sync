// Only a person merges in this repo. Claude Code runs this before each shell
// command an agent asks for (see ../settings.json). Exit 2 blocks the command,
// exit 0 lets it through.
//
// It blocks merging a pull request, turning on auto-merge, pushing to main, and
// changing the GitHub rules that protect main. It reads the command's text, so
// it can't see inside a script file the command runs. It is a guard against an
// agent helpfully merging, not a wall against one set on it.
//
// Tests: test/factory/no-merge-hook.test.ts

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const PROTECTED = "main";

const MUTATIONS =
  /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|updateRefs?|(update|delete)(RepositoryRuleset|BranchProtectionRule))\b/;
const MERGE_IN_CODE = /pulls\/[^\s"'`]+\/merge\b|\/auto_merge\b|\bpulls\.merge\(|\bgh\W+pr\W+merge\b/;

/**
 * Splits shell text into simple commands: { words, stdin }. Quoted text stays
 * one word, so a commit message that mentions a merge isn't mistaken for one.
 * Commands inside $(...) and backticks are returned as well.
 */
function parse(text) {
  const commands = [];
  const heredocs = [];
  let command = { words: [], stdin: "" };
  let word = null;
  let next = "word"; // what the next word is: "word", "skip" (a redirect's file) or "stdin" (<<<)

  const endWord = () => {
    if (word === null) return;
    if (next === "word") command.words.push(word);
    if (next === "stdin") command.stdin += word;
    word = null;
    next = "word";
  };
  const endCommand = () => {
    endWord();
    if (command.words.length > 0) commands.push(command);
    command = { words: [], stdin: "" };
  };
  /** Reads a $(...) or `...` starting at i; returns the index just past it. */
  const substitution = (i) => {
    const tick = text[i] === "`";
    const start = tick ? i + 1 : i + 2;
    let end = start;
    for (let depth = 1; end < text.length; end++) {
      if (tick ? text[end] === "`" : text[end] === ")" && --depth === 0) break;
      if (!tick && text[end] === "(") depth++;
    }
    commands.push(...parse(text.slice(start, end)));
    word = `${word ?? ""}$(${text.slice(start, end)})`;
    return end + 1;
  };

  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      if (text[i + 1] !== "\n") word = (word ?? "") + (text[i + 1] ?? "");
      i += 2;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      word = (word ?? "") + text.slice(i + 1, end === -1 ? undefined : end);
      i = end === -1 ? text.length : end + 1;
    } else if (c === '"') {
      word ??= "";
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") {
          word += text[i + 1] ?? "";
          i += 2;
        } else if (text[i] === "`" || text.startsWith("$(", i)) i = substitution(i);
        else word += text[i++];
      }
      i++;
    } else if (c === "`" || text.startsWith("$(", i)) {
      i = substitution(i);
    } else if (c === "#" && word === null) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (text.startsWith("<<", i) && text[i + 2] !== "<") {
      endWord();
      const [all, dash, , mark] = /^<<(-?)\s*(["']?)([^\s"';|&<>()]*)\2/.exec(text.slice(i));
      heredocs.push({ mark, dash, command });
      i += all.length;
    } else if (c === "<" || c === ">" || (c === "&" && text[i + 1] === ">")) {
      if (word !== null && /^\d+$/.test(word)) word = null; // the 2 in 2>&1
      endWord();
      const [all] = /^[<>&|]+/.exec(text.slice(i));
      next = all === "<<<" ? "stdin" : "skip";
      i += all.length;
    } else if (c === "\n") {
      endCommand();
      i++;
      for (const { mark, dash, command: owner } of heredocs.splice(0)) {
        while (i < text.length) {
          const end = text.indexOf("\n", i);
          const line = text.slice(i, end === -1 ? undefined : end);
          i = end === -1 ? text.length : end + 1;
          if ((dash ? line.replace(/^\t+/, "") : line) === mark) break;
          owner.stdin += `${line}\n`;
        }
      }
    } else if (";|&()".includes(c)) {
      endCommand();
      i++;
    } else if (/\s/.test(c)) {
      endWord();
      i++;
    } else {
      word = (word ?? "") + c;
      i++;
    }
  }
  endCommand();
  return commands;
}

/** The value of a flag, written "-X PUT", "-XPUT", "-sX PUT" or "--method=PUT". */
function method(words) {
  for (const [i, word] of words.entries()) {
    if (/^(-[a-zA-Z]*X|--method|--request)$/.test(word)) return words[i + 1]?.toUpperCase();
    const joined = /^(?:-[a-zA-Z]*X|--method=|--request=)([A-Za-z]+)$/.exec(word);
    if (joined) return joined[1].toUpperCase();
  }
  const sendsData = /^(-[fFdT]|--(field|raw-field|input|data|json|form|upload-file|post|body)\b)/;
  return words.some((word) => sendsData.test(word)) ? "POST" : "GET";
}

/** Why a GitHub API call (gh api, curl, wget) is blocked, or null. */
function checkApiCall(words, stdin) {
  const everything = [...words, stdin].join("\n");
  const paths = words
    .filter((word) => !/\s/.test(word))
    .map((word) => word.replace(/[?#].*$/, "").replace(/\/+$/, ""));
  const calls = (pattern) => paths.some((p) => pattern.test(p));

  if (calls(/(^|\/)graphql$/) && MUTATIONS.test(everything)) return "merging or changing main's rules through GraphQL";
  if (["GET", "HEAD"].includes(method(words))) return null;
  if (calls(/(^|\/)pulls\/[^/]+\/merge$/)) return "merging a pull request";
  if (calls(/(^|\/)auto_merge$/)) return "turning on auto-merge";
  if (calls(new RegExp(`(^|/)git/refs/heads/${PROTECTED}$`))) return `moving ${PROTECTED}`;
  if (calls(/(^|\/)(rulesets(\/[^/]+)?|branches\/[^/]+\/protection(\/.+)?)$/)) return `changing the rules that protect ${PROTECTED}`;
  if (calls(/(^|\/)merges$/)) {
    const base = /\bbase"?\s*[=:]\s*"?([^\s",}]+)/.exec(everything)?.[1];
    if (base === undefined || base === PROTECTED) return `merging into ${PROTECTED}`;
  }
  return null;
}

const git = (dir, ...args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout?.trim() ?? "";

/** Why a git command is blocked, or null. `state` follows cd and checkout along the line. */
function checkGit(words, state) {
  let dir = state.dir;
  let i = 0;
  for (; words[i]?.startsWith("-"); i++) {
    if (words[i] === "-C") dir = path.resolve(dir, words[++i] ?? "");
    else if (/^(-c|--git-dir|--work-tree|--namespace)$/.test(words[i])) i++;
  }
  const [subcommand, ...args] = words.slice(i);
  const names = args.filter((arg) => !arg.startsWith("-"));

  if (subcommand === "checkout" || subcommand === "switch") {
    if (names.length > 0 && !args.includes("--")) state.branch = names[0];
    return null;
  }
  if (subcommand !== "push") return null;
  if (args.some((arg) => /^--(all|branches|mirror)$/.test(arg))) return `pushing every branch, ${PROTECTED} included`;

  const current = () => state.branch ?? git(dir, "symbolic-ref", "--short", "HEAD");
  // Flags whose value is a separate word would otherwise read as the remote.
  const targets = args
    .filter((arg, at) => !arg.startsWith("-") && !/^(-o|--push-option|--receive-pack|--exec|--repo)$/.test(args[at - 1] ?? ""))
    .slice(1);
  if (targets.length === 0) {
    const upstream = state.branch ? "" : git(dir, "rev-parse", "--abbrev-ref", "@{push}");
    return current() === PROTECTED || upstream.endsWith(`/${PROTECTED}`) ? `pushing to ${PROTECTED}` : null;
  }
  for (const target of targets) {
    let to = target.replace(/^\+/, "").split(":").pop().replace(/^refs\/heads\//, "");
    // HEAD, or a name only the shell knows, such as $(git branch --show-current).
    if (to === "HEAD" || to === "@" || to.includes("$")) to = current();
    if (to === PROTECTED || to === "*") return `pushing to ${PROTECTED}`;
  }
  return null;
}

/** Why the shell text is blocked, or null. */
function check(text, state) {
  const vars = new Map();
  for (const { words: raw, stdin } of parse(text)) {
    const words = raw.map((word) => word.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => vars.get(a ?? b) ?? all));
    for (const word of words) {
      const set = /^(\w+)=(.*)$/s.exec(word);
      if (!set) break;
      vars.set(set[1], set[2]);
    }
    if (words[0] === "cd" && words[1]) state.dir = path.resolve(state.dir, words[1]);

    // Any position, so sudo, env, timeout, xargs and "then" need no list of their own.
    for (const [i, word] of words.entries()) {
      const name = path.basename(word).replace(/\.exe$/, "");
      const rest = words.slice(i + 1);
      let why = null;
      if (name === "git") why = checkGit(rest, state);
      else if (name === "gh") {
        const names = rest.filter((arg, at) => !arg.startsWith("-") && !/^(-R|--repo)$/.test(rest[at - 1] ?? ""));
        if (names[0] === "pr" && names[1] === "merge") why = "merging a pull request";
        else if (names[0] === "api") why = checkApiCall(rest, stdin);
      } else if (name === "curl" || name === "wget") why = checkApiCall(rest, stdin);
      else if (/^(ba|z|da|k)?sh$/.test(name)) {
        const flag = rest.findIndex((arg) => /^-[a-z]*c$/.test(arg));
        why = check(`${flag === -1 ? "" : (rest[flag + 1] ?? "")}\n${stdin}`, state);
      } else if (name === "eval") why = check(rest.join(" "), state);
      else if (/^(python[\d.]*|node|deno|bun|tsx|ruby|perl|php)$/.test(name)) {
        const code = [...rest, stdin].join("\n");
        if (MERGE_IN_CODE.test(code) || MUTATIONS.test(code)) why = "merging a pull request from a script";
      }
      if (why) return why;
    }
  }
  return null;
}

const input = JSON.parse(readFileSync(0, "utf8"));
const why = check(String(input.tool_input?.command ?? ""), { dir: input.cwd ?? process.cwd(), branch: undefined });
if (why) {
  console.error(
    `Blocked: ${why}. In this repo only a person merges, on GitHub. ` +
      "Leave the pull request open, say it's ready to merge, and stop there. Don't look for another way to do it.",
  );
  process.exit(2);
}
