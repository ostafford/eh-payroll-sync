# The sync runs on settings saved in the client's own database

## Status

accepted. Amends ADR-0007 (how long a job can wait between tries).

## Context

The field map, with its pay settings, was built into each client's copy of the code, and so was the Leave type mapping. So every client needed their own build, and the only other copy was a file on one person's computer. The setup page (#260) needs one release to suit every client, and a client to be able to change a setting without a build (#305).

## Decision

- **The Worker reads the field map from D1** on every run (`client_settings`), and the Leave type mapping when leave isn't off. A saved one acts from the next run, with no deploy.
- **Until one is saved, it uses the one built in.** So an update changes nothing by itself, and a database from before the table still works.
- **Saved once means saved for good.** `sync_meta` holds `saved_<key>_at`. A row that's gone after that is a fault, never a reason to fall back to the built-in map, which may be old.
- **A missing or unusable saved map stops the sync.** Nothing goes to EH. The cron posts one alert a day, and `/health` isn't ok. It also skips the approval sweep, so no approval is marked as seen; the next sweep after the fix finds them all. Jobs already queued wait, for about 17 hours in all. After that each is a dead letter, whose System alert names the person. A database that can't be read for a moment isn't this: those jobs retry as usual.
- **Leave stops by itself, and only leave.** A bad mapping raises the daily Leave balances alert, in words that name the cause.
- **The files stay, and `npm run save-settings` saves them.** It says what differs before it replaces anything. `update.sh` and `npm run deploy` save only what was never saved. If a file differs later, they say so and change nothing: an old copy of a file must not undo a newer setting.
- **The wizard compares before the field check and the field map stages change anything, and saves just before the deploy**, the moment a new map went live before. Saving at the end of each stage would put a half-made map on a live sync when someone stops in between.
- **The field check's choices are saved beside the map**, as a copy. The sync doesn't read them.
- **The local checks and the link stage still read the files.** The preflight and the link stage have to show what a new map would do before it's live (RUNBOOK, "Switching the Payroll ID source").

We considered falling back to the built-in map whenever the saved one can't be used. The sync would keep going, but on settings nobody chose, and could write wrong details to staff records without anyone knowing.

## Consequences

- **Changing the map is now: edit, then `npm run save-settings`.** A deploy alone no longer changes it. `npm run deploy` and `update.sh` say so when it matters.
- **A held job can outlast ADR-0007's claim windows.** A job held from its first try has sent nothing, so that's harmless. One that had already sent a Correction message, was then retried, and met a broken map could send it a second time. We accept that: a repeated message does less harm than giving up every waiting edit after 15 minutes.
- **A release that adds a field map setting needs care.** The wizard saves just before it deploys, so the old version reads the new map for about a minute. If it refuses the map, the sync waits until the deploy lands.
- **Each run reads D1 once more.** It's one small row.
- **The version before this still runs with the new table.** It never reads it, and uses the map it was built with. Going back to it after changing a saved map brings the older map back.
- **The same rules as the files apply to what's saved.** Each kind refuses or drops anything it doesn't know, so no staff details get in (ADR-0001).
- The built-in map goes once every client has saved theirs (#320).
