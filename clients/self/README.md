# `clients/self/`

This deployment's field map. **One repo clone = one client**, so the map lives
here (no `FIELD_MAP_CLIENT` needed).

**The sync runs on the copy saved in its own database** (ADR-0019). After changing
a file here, run `npm run save-settings`: it says what differs, saves it, and the
sync uses it from its next run. A deploy alone doesn't change it.

`field-map.json` is **this client's own, so git ignores it** (like `.dev.vars`):
`git pull` never changes it, and an update can't collide with it. `npm install`
copies in a **placeholder** (a copy of `clients/_example/`) so the code builds.
During onboarding, `npm run discover -- --client self` overwrites it with a draft
built from the client's real Connecteam fields and Employment Hero IDs. Tune that
draft, then `npm run validate-field-map -- --client self`. A deploy refuses the
placeholder, a missing map or an invalid one. **Back the finished map up** with
`.dev.vars` and `field-picks.json`: none of them is on GitHub.

**Employee success messages** (#71) are on here: `"messages": {
"employeeSuccess": true }`, so each employee gets one "Thanks…" DM on their
first successful sync and when a Correction is fixed (never on an ordinary
edit). Set it to `false` and run `npm run save-settings` to turn them off. A map without the
`messages` line has them **on** too.

**Admin success notices** are on here too (`"adminSuccess": true`): a ✅ in the
alerts channel at the same two moments, so an admin sees each new hire land.
On a new client's go-live, every existing approved employee syncs at once, so
consider setting it to `false` for that first run and switching it on after.

**`profilePath`** is where an employee edits their details in the Connecteam
app. Every Correction message ends "To fix: go to <profilePath> and update
it." Profile sections are each client's own choice, so confirm it on their app.

**`automatedNote`** is the closing line on every message to an employee or
manager, so nobody mistakes it for a colleague writing. The default ("This is
an automated message from the Employment Hero sync.") suits any client; set
their own wording, or `""` for none. Admin-channel messages never carry it.

Running several clients from one deployment instead? Add each under
`clients/<slug>/`, register it in `src/mapping/registry.ts`, and set
`FIELD_MAP_CLIENT=<slug>`.

**`field-picks.json`** (#112) records which of the client's own Connecteam
fields feeds each field the sync needs: `{ "id": 43566219 }` (plus, for a
dropdown, `"options": { "Full-time": "FullTime", "Volunteer": null }`, where `null`
means not synced: a Correction message), `{ "skip": true }`
(optional fields only), or `{ "create": true }` (waiting on `create-fields`,
which swaps in the new field's ID). The wizard's field check (`npm run field-check`)
writes it. The field check, `create-fields` and `discover` all read it before
matching by name. Remove an entry to be asked about that field again. Git
ignores it, like `field-map.json`.
