# Skills for agents working in this repo

Matt Pocock's public skills, copied here so that a scheduled cloud run can use
them. Such a run gets the skills saved in the repo, not the plugins on someone's
own computer or account.

`CLAUDE.md` says which skill to use when, and which rules win over any skill.

- **Source:** <https://github.com/mattpocock/skills>, the four folders in
  `skills/` that hold skills: `engineering`, `productivity`, `misc` and
  `in-progress`. Matt calls the last one beta, and no longer maintains `misc`.
- **Commit:** `558baad362af1352fb24c7998d758ba15ed8d581` (28 December 2026)
- **Licence:** MIT, in [`LICENSE-mattpocock-skills`](LICENSE-mattpocock-skills).
  Part of `pr` comes from HumanLayer's `show-me` skill, also MIT, in
  [`LICENSE-humanlayer-skills`](LICENSE-humanlayer-skills).

## What differs from Matt's

- **Agents can start every skill here.** Matt marks 24 of them for a person only.
  That one line, `disable-model-invocation`, is `false` in these copies. The
  change has a commit of its own, so it can be undone.
- **`git-guardrails-claude-code` is left out.** It blocks every push, so a run
  couldn't open its pull request, and this repo has its own guard in
  `.claude/hooks/`.
- **`agents/openai.yaml` is left out of each skill.** It's a label for another tool.

`code-review` here replaces Claude Code's own skill of that name.

## Updating them

They don't update by themselves. To update, in a new branch:

1. Copy the skills and the licences again from the source, without the `agents`
   folders and the skill left out above. Commit that.
2. Read what changed (`git diff`), because agents follow these files.
3. Set `disable-model-invocation` to `false` again, in a commit of its own.
4. Change the source commit above, and open a pull request.

Don't edit the copies otherwise: the next update would undo it. Rules for this
repo belong in `CLAUDE.md`, and lessons in `docs/agents/lessons.md`.
