# Unlinking someone, and leaving one person out

## Status

accepted. Amends ADR-0009 (which had no unlink, and told nobody about a part-filled bank account or address).

## Context

A wrong link was undone by hand in three places: pausing the queue, clearing the Payroll ID in EH, and deleting a database row. Missing one of them could send a full sync over someone's pay record. People could also only be left out of the sync as a group, by a Connecteam answer such as Employee Status (#312).

## Decision

Both are the admin's choice about one person, made with `npm run person` until the control panel has them. Each has a table of its own (migration 0017), which the sync checks for every job, whatever queued it. Until someone runs the command both are empty and nothing changes.

### Unlink

- **It holds them.** Their EH employee, Payroll ID and Baseline are forgotten, and they become a Held employee. No edit, approval, sweep or recheck sends anything for them until the admin links them, or marks them a new hire, in the link stage. A new hire still waits for their onboarding pack to be approved. They can have been linked without that (ADR-0018), and the daily recheck runs Held people as if approved, so the sync checks. "Don't link this person" leaves them held.
- **`unlinked_from` is written first** and is what holds them, so a command cut off partway leaves them held and running it again finishes it. Only a Link list answer confirmed after they were unlinked counts: an old "New hire" stays on the list after the person is created, and would create them a second time. While it's there, a job that was already running can't store an EH employee for them again. A link deletes it, and so does EH accepting the new record of someone marked a new hire.
- **The sync writes nothing to EH.** EH has no tested, safe way to clear a field (#135): `""` is ignored, and `"(clear)"` was taken as a suburb. So the admin clears the External ID, and the command checks it's gone. One copied from a Connecteam field is the client's own and is left alone.
- **Forgetting to clear it is safe.** Linking them to another EH employee is refused with a Can't-link alert. As a new hire they're held, with a notice that names the EH employee, because the sync would otherwise find the old record by Payroll ID and write over it.
- **Undoing it** is linking them to the same EH employee again. A new Baseline is taken then, so the link stage shows what they changed meanwhile and the admin picks.

Considered: `unlinked-<id>` as the External ID, which EH would accept, but it leaves an odd value on a staff record. And keeping the link's data to put back, but a Baseline from before says nothing about what the admin wants now.

### Leave out

- They're never created, updated or messaged, and `/status`, the digest and `/health` count them as left out. They stay in EH as they are. Leave balances aren't part of the sync, and carry on for someone in EH.
- One check still runs first: if the sync may have left their address blank in EH (ADR-0007), the admin hears about it.
- **Undoing it** keeps their link and Baseline, and the next sweep queues them once, so what they changed meanwhile is sent.

### A change after someone is linked reaches payroll, or the admin is told

- **A bank account or address part-filled for a day** is told to the admin once. It's still sent by itself once it's whole.
- **A change made in the link stage to someone the sync linked while it was open** isn't saved, and the stage names them.

## Consequences

- Unlinking has one step by hand in EH. If `"(clear)"` is ever shown to work on an External ID, the command could do it.
- If a link replaced another External ID (ADR-0015), the old one isn't stored, so it can't be put back. The command says it was replaced.
- Someone unlinked and then left out stays unlinked when they're included again.
