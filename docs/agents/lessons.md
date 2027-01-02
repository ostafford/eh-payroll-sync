# Lessons

Mistakes earlier runs made in this repo, so the next one doesn't repeat them.
`CLAUDE.md` and the issue you're working on always win over a lesson.

## Reading them

Before you plan a change, pick the tags it touches and read those lines, with
your own tags in place of these two:

```sh
grep -E '^- .*\[(timing|database)\]' docs/agents/lessons.md
```

The tags. Use only these:

- `timing`: events out of order, retries, queues, schedules, two things at once.
- `database`: queries, writes and migrations.
- `mapping`: turning Connecteam's fields into Employment Hero's.
- `integrations`: how Connecteam, Employment Hero or their fakes behave.
- `setup`: the wizard, the update script and what a client's copy goes through.
- `security`: who may call, keys, personal details, and input from outside.
- `testing`: how tests are written, run or trusted.
- `tooling`: git, GitHub, installing and building.

A new tag needs its own line above. In another repo, swap in the tags that fit.

## After a mistake

A mistake counts when the same check failed more than once, a review found a real
bug, or a wrong assumption cost a retry. Read the whole list, then do one of
these in the same pull request as the work:

- **It isn't here yet:** add one line at the top of the list, in the shape the
  others have: one or two tags, what to do next time, why, the issue and the date.
- **It's here already, so this is a repeat:** write a test, type or lint rule
  that fails on that mistake, using tools the repo already has. See it fail on the
  mistake, then delete the lesson: the check remembers it from now on.
- **It's a repeat no check can catch:** sharpen the line and add this issue's
  number.

Say in the pull request which one you did. Keep keys, names and other personal
details out of this file.

## Keeping it short

When your line takes the list past 20, tidy it in the same pull request, in a
commit of its own:

1. Merge lessons that say the same thing.
2. Delete those that no longer hold, or that a check already catches.
3. If more than 15 are left, delete the least useful until 15 are.

List every line you merged or deleted in the pull request, so Okky can bring one
back. To count them: `grep -c '^- \[' docs/agents/lessons.md`.

## The list

- [timing] [database] When a new choice replaces an older one, compare their times instead of trusting that the older row was deleted, and check what a second run does after stopping between any two statements. A new hire's `pending_link` row stays after they're created, so an unlink cut off before deleting it, then run again, would have created them in EH a second time. (#312, 2027-01-02)
- [setup] [testing] When you save what a screen holds, test undo and move after every kind of pick, and read back what was saved. Undoing a link cleared the link but not its detail picks, so the row was saved as a "don't link" nobody gave, which on the next run would have released the person to be created in EH a second time. (#311, 2027-01-02)
- [security] [setup] When a tool approves something for clients, check it against what clients already have, not against the copy being approved. Signing checked a new key against the new release's own list, so it reported success on a release every installed page would refuse. (#306, 2027-01-02)
- [timing] [database] When a marker says "this row should exist", write the row first, and before calling the row missing, read it again after seeing the marker. The Worker read the row, then the marker, so a first save landing between the two looked like lost settings and would have stopped a healthy sync with an alert. (#305, 2027-01-02)
- [testing] Don't use `canonicalJson` to tell a missing value from `null`: it writes both as `null`. A dropdown answer newly marked "not synced" was reported as only a change of order. (#305, 2027-01-02)
- [tooling] Make a claim's 8-character code with `node -e 'console.log(require("crypto").randomBytes(4).toString("hex"))'`, and read the comment back before waiting. `xxd` isn't installed here, so the claim went up with no code and had to be edited. (#305, 2027-01-02)
- [setup] [timing] When a save starts to act on people the admin didn't touch, list every other answer they can give and check each is still known on the next save, and that something will run the person afterwards. Holding people left undecided forgot an earlier "Don't link", which was stored nowhere, and never reached someone whose approval had already come and gone. (#264, 2027-01-02)
- [tooling] To try the Worker with no way to reach a real account, run `wrangler dev` inside `unshare -rn`, and bring its loopback up first with a small Python `SIOCSIFFLAGS` call: `ip` isn't installed here. Without loopback even local `wrangler d1` commands fail, with only "fetch failed". (#298, 2027-01-02)
- [timing] Before a sync job clears a mark the sweep reads, such as `pending_link.queued_at`, check what the next minute's sweep does while that job is still running or waiting to retry. Clearing it for an unarchived person let the sweep queue a second job, and a confirmed new hire skips the Pre-create check, so they could have been created in EH twice. (#263, 2027-01-02)
- [testing] When a screen line shows a client's own text, such as a field name, test it with a long one at 60 and 80 columns and check the words after it. The link screen cuts a line at its end, so a long name pushed "EH External ID" off the header, and a test with a short name passed. (#259, 2027-01-02)
- [setup] When you add or change a message in the wizard, check what clears the screen after it. `finish` and every `stage` do, so a warning printed just before is gone on a real terminal, and tests never see that because their output isn't one. Put what matters in the `SKIPPED` line too: what happened, the full address, any numbers to compare, and a pointer you've checked leads to the answer. (#286, #288, 2027-01-01)
- [testing] Before trusting a try-out against `wrangler dev`, check that its port was free and that `/health` shows the data you put in. Stopping `npx wrangler dev` leaves the server itself running, so the next try quietly used the last one's empty database. (#282, 2026-12-31)
- [setup] When a fix changes when a script can or can't read a value, follow that value to every message it decides, and check each message for every outcome. Once the wizard could read a 503 from `/health`, it saw the first approval check had run and promised a new employee "within ~1 minute" from a sync that couldn't send anyone; once reads had a time limit, a slow Worker was called not deployed. Include the messages already there: a new to-do line knew Connecteam's list hadn't been read, while the old warning beside it still said the webhook was missing. (#278, #284, #291, 2027-01-01)
- [testing] Before stubbing a reply from our own Worker, read what it really sends, status code included. A stub had `/health` answer 200 when not ok; the Worker sends 503, so the test checked a message no client can see. (#273, 2026-12-31)
- [testing] When a test runs a script, check its exit status, not that stderr is empty. A harmless Node warning failed the test, and `update.sh` runs `npm test`, so it would stop a client's update. (#272, 2026-12-31)
