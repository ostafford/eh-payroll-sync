# Releases are signed by hand, with one of two keys

## Status

accepted.

## Context

Clients will install updates from the control panel, without Git (#260, #306). Whoever can put a file where the panel looks could then run code that reads staff tax file numbers and writes to payroll. The download address, GitHub and CI are all places someone could get into, and agents work in this repo. So the panel has to check for itself that an update comes from the integrator.

## Decision

- **A release is three things under one number:** the built files (`sync.js`, and `page.js` once the panel exists), `release.json`, and `release.sig`. `release.json` holds the number, the commit, the notes, a hash of each built file and the database changes themselves.
- **The signature is Ed25519, over `release.json`.** That covers everything else. Nothing in the file is read until the signature holds.
- **Two keys from the first release.** One in use, and a spare kept somewhere separate. The panel trusts both. Their public halves are in `src/release/trusted-keys.json`, so they're built into the page. Until both are there, nothing can be signed.
- **Only the integrator signs, at a keyboard.** The private half is a file locked with a passphrase, kept outside the repo. No flag or variable can give the passphrase. Preparing needs no key, so agents and CI may do that.
- **Signing builds the release again** from its commit, and stops unless every byte is the same. So a prepared release that someone altered can't be signed by mistake. `main` must once have been at that commit: one from inside a merged pull request can hold code that `main` never did.
- **A release is built from a clean copy of its commit, with that commit's own packages**, which npm checks against the lockfile. Nothing else on the integrator's computer gets in, such as a client's settings or a changed package.
- **Signing also checks the key against the newest release**, because that's what clients' pages trust. It refuses a key they don't know yet.
- **A lower number is refused, and the same number isn't.** An old release can't be passed off as an update, and pressing **Update** twice does no harm.
- **Each release's database changes must work with the version before it.** CI runs the older version's own Worker tests against the new database, for the newest release and for `main` before the change. It also applies the changes to a database with made-up rows, and refuses one that fails there, or that loses or changes a row. It refuses an edit to a migration clients already ran.

We considered letting a GitHub workflow sign. It's less work for each release, but then anyone who gets into GitHub can sign.

## Consequences

- **Losing both keys means every client has to replace their page by hand.** Nothing else can make an installed page trust a new key.
- **A key is replaced by a release signed with the other one.** A client who hasn't installed that release doesn't trust the new key yet (RUNBOOK, "If a release key is lost or copied").
- **A copied key stays dangerous on each client's page until they install the release that drops it.** There is no way to withdraw a key from a distance.
- **The signature shows who made a release, not that it's good.** Review and tests still do that.
- **The signing tools themselves run from the integrator's folder.** If their computer is taken over, none of this helps.
- **The newest release is known by its tag.** Forget the tag, and the number, key and database checks compare with the one before.
