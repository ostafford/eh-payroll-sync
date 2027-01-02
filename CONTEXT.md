# eh-payroll-sync

A reusable integration **template** that syncs employee-entered details (personal, contact, and payroll-sensitive: TFN, bank, super) from Connecteam into Employment Hero Payroll, so staff enter their details once (in Connecteam) rather than twice. Deployed once per client — each client gets an isolated Cloudflare Worker, D1, domain, and credential set; all client-specific values (IDs, field map) are external config, never code (see Saved settings).

## Language

**EH** / **Employment Hero Payroll**:
The sync target. Specifically the Employment Hero Payroll product (formerly KeyPay / "payroll classic"), AU region — API base `https://api.yourpayroll.com.au/api/v2`, API-key auth, business identified by `businessId`.
_Avoid_: "Employment Hero" unqualified, EH HR platform, `api.employmenthero.com`, KeyPay (legacy name)

**Connecteam**:
The system of record where employees enter their own details. Source of the sync. Data lives in user profile fields (built-in + custom fields) and Onboarding packs.

**Sync**:
One-way propagation of an employee's details from Connecteam to EH, triggered by a Connecteam webhook. The Sync never carries EH data back to Connecteam; its only return signal is a correction message (see Correction message). Leave balances go the other way, and are not part of the Sync (see Balance refresh).

**Employee record**:
The person's record in EH Payroll. Created or updated by the sync. Can exist in EH in an **Incomplete** state.

**Incomplete** (EH employee status):
EH Payroll's own status for an employee record that was created with less than the data EH needs to be payroll-ready. Minimum fields to create at all: first name, surname, start date, employment type, tax file number.

**Validation failure**:
The condition that triggers a correction message. Covers: EH rejects the write (**HTTP 400** with a `{ message: "Field: reason" }` body — e.g. a malformed BSB), or the resulting employee record stays **Incomplete**. Note EH does *not* reject a bad TFN at the API — it stores it and the record stays Incomplete, so a wrong TFN surfaces only through the Incomplete status, not a 400. The user's phrase "checksum verifies it's incorrect" refers to this whole condition.
_Avoid_: checksum, 422

**Correction message**:
One of the outbound message types. Sent to the **employee** who entered bad data (data that failed EH validation), as a DM from the Connecteam **custom publisher**. On the third failed Correction cycle it also goes to the employee's Direct manager.
_Avoid_: notification, alert

**Manual-follow-up notice**:
Second message type. Posted to the admin **channel**. For data that synced fine but needs a payroll admin to finish something in EH by hand: non-resident / working-holiday-maker tax scale, SMSF super, `INTERNATIONAL` address. The sync still completes with a safe default. Four kinds are informational only, all about a Linked employee: their bank account or address has stayed part-filled for a day, so it hasn't been sent; they cleared a field in Connecteam, which the sync never clears in EH; their super wasn't sent because EH already holds a different fund and the sync can't tell which is newer; or they added or changed a self-managed super fund, which the sync never sends. None makes the sync a Manual follow-up, and each leaves the outcome as it was (ADR-0009).

**System alert**:
Third message type. Posted to the admin **channel**. For failures the employee cannot fix — EH outage, auth failure, bugs — raised when a queue message dead-letters. One can also come from a sync that goes on, and is about a single Linked employee: EH may have blanked their address during a sync without the old one being put back, so the admin checks it and enters it by hand (ADR-0009).

**Success message**:
Fourth message type (issue #71). A one-off DM to the **employee**: once on their first successful sync ("received in Employment Hero"), and once when a Correction cycle is fixed, naming what the Correction asked about ("your bank details have now been updated in Employment Hero"). Never on an ordinary edit, and never claims the record is Complete. Per client: `messages.employeeSuccess` in `field-map.json` (on unless set to `false`).

**Admin success notice**:
The admin-channel twin of the Success message: a ✅ naming the employee at the same two moments, so an admin sees each new hire land. Not posted when the sync lands as a Manual follow-up (that notice says the sync completed). Per client: `messages.adminSuccess` in `field-map.json` (on unless set to `false`).
_Avoid_: confirmation, receipt

**Custom publisher**:
A Connecteam feature: a named non-human sender that the API can post chat messages as.

**Onboarding pack**:
A Connecteam Onboarding-feature assignment for one user, with fields split between user-completed and admin-completed. Every user always has one. States, and how the Onboarding API represents each:
- **In Progress** — `status: in_progress`, `isWaitingApproval: false`
- **Ready for review & approval** — `status: in_progress`, `isWaitingApproval: true`
- **Approved** (admin clicked "Approve Onboarding") — `status: completed`

For a new hire, the initial EH sync fires when their assignment first reaches `status: completed`, detected by a 1-minute cron poll of the Onboarding API diffed against stored state (there is no approval webhook — see ADR-0002). After approval, further profile-field edits sync via the `user_updated` webhook. A confirmed pair on the Link list and a Linked employee don't need approval (see ADR-0018).

**Correction cycle**:
One attempt to sync a user that ended in a Validation failure, plus the resulting Correction message. Cycles for a user do not auto-retry — the next attempt only happens when the user edits their Connecteam data again. First two cycles message the employee only; the third also messages their direct manager. The counter resets on a successful sync.

**Payroll ID** / **External ID**:
EH Payroll's `externalId` field on an employee (labelled "External ID" in the EH UI's General settings), and the cross-system match key. It's the person's CT User ID, unless the client's EH External IDs are already set by another system and the client keeps copies of them in a Connecteam field (filled in for that person): then it's that value, and linking them writes nothing to EH. Never the EH Employee ID. Email is only a fallback for the very first match.

**CT User ID**:
The number Connecteam gives every user automatically. It can't be edited. The normal Payroll ID.

**EH Employee ID**:
EH's own number for an employee record, shown in its URL and labelled "Employee ID" in EH's General settings. It identifies the record inside EH; it is never the Payroll ID. A client may keep it in a Connecteam field as their own reference; the sync never matches on it or writes it, but that field can serve as the EH Employee ID hint.
_Avoid_: "Employee ID" on its own: EH and a client's Connecteam field both use the phrase for different numbers

**EH Employee ID hint**:
A Connecteam field holding each person's EH Employee ID, chosen at setup. The link stage uses it only to suggest which EH employee someone is, or to confirm a match already found; the admin still decides. It never becomes the Payroll ID, and it never on its own allows a link that replaces an External ID or holds a new hire.
_Avoid_: backup Payroll ID, secondary match key

**Pre-existing employee**:
A person who already has an EH employee record, created outside the sync (e.g. entered by hand and already paid), before the client's go-live. Each one is matched either by the Payroll ID the client copied into Connecteam, or through the Link list the admin confirms at setup. The sync links them by setting their Payroll ID, if EH doesn't already hold it, and then sends only what changed since their Baseline. Someone on the Link list is linked without their onboarding pack being approved, once their turn comes (see Linking trial); someone matched by a copied Payroll ID is linked on approval. From then on they're a Linked employee. Anyone hired after go-live is not pre-existing.
_Avoid_: legacy employee, manual employee

**Link list**:
The confirmed pairs of a Connecteam user and an existing EH employee, which the admin approves during setup, for Pre-existing employees not already matched by Payroll ID. A **confirmed pair** waits on the list until its turn comes (see Linking trial), whether or not that person's onboarding pack is approved. The list also holds people marked "New hire, not this person", who aren't pairs and wait for approval like any new hire. Anyone else the link stage shows is **undecided** until the admin answers, whether or not EH has a possible match: they aren't on the list, and are held on approval (see Held employee). Someone who joins after the list is first **finished** (saved at the end of the link stage) is a new hire without being asked about, unless an EH employee might be them.
_Avoid_: match list, mapping

**Close name**:
A name that might be the same person's though it isn't the same: a nickname, a typo, a changed surname with the same mobile. The link stage shows it as "similar name", and only ever suggests it; nobody is linked from it without the admin's answer (ADR-0010).
_Avoid_: fuzzy match, partial match

**Linking trial**:
The first links made on a deployment: up to 5 confirmed pairs, so the admin can check them in EH before anyone else is linked. The admin starts it, and later **releases** the rest, both in the link stage. Until it's started no confirmed pair links, and until it's released only the trial pairs do. After the release every confirmed pair links, those confirmed later included. With 5 pairs or fewer there's no trial: starting releases them all (see ADR-0018).
_Avoid_: canary, pilot, first batch

**Linked employee**:
A Pre-existing employee whose link has been made. From then on, EH is the source of truth for them: only what they change in Connecteam afterwards is synced, and only the parts that differ from their Baseline. Their edits sync whether or not their onboarding pack is approved. They never go back to a full sync unless the admin unlinks them (see ADR-0009, Unlinked).
_Avoid_: migrated employee, legacy employee

**Baseline**:
What a Pre-existing employee's Connecteam data looked like when EH was last known to be right for it. It's first taken when the admin confirms their pair in the link stage, minus any detail the admin chose to take from Connecteam, and it moves on each sync EH accepts. It's kept as fingerprints, never values, and is used only to tell what has changed since. Every change after it reaches EH once the link is made, including changes made while the link waited its turn or was blocked. An incomplete bank account or address waits until it's filled in, and then goes whole; the admin is told once it has waited a day.
_Avoid_: snapshot, last-known profile

**Unlinked**:
Someone whose link the admin took off because it was wrong. They're a Held employee: nothing syncs for them until the admin links them again or marks them a new hire. Their EH record stays as it is, apart from the Payroll ID the admin clears there (see ADR-0021).
_Avoid_: undecided (never answered in the link stage), disconnected

**Left out**:
Not synced, by choice: never created, updated or messaged, and never counted as waiting. Either one person the admin chose (**not included**), until they're **included** again, or everyone with a given Connecteam answer, such as an Employee Status (see ADR-0021).
_Avoid_: excluded, ignored, archived

**Pre-create check**:
Before the sync creates anyone in EH, it looks for an EH employee who is already the same person: by email, by TFN, or by name and date of birth. If it finds one, nothing is created (see ADR-0010).
_Avoid_: duplicate check, dedupe

**Held employee**:
An approved Connecteam user the sync won't create yet: the Pre-create check found them in EH, or the admin left them undecided in the link stage or unlinked them. Nothing is written to EH for them until the admin either links them to an EH employee or confirms them as a new hire, in the link list, or fills in the Payroll ID EH already holds for them in Connecteam.
_Avoid_: blocked employee, collision

**Existing-match notice**:
The admin-channel message saying someone is a Held employee: which EH employees they may be, and which details matched or disagreed. It never shows the values themselves. Distinct from a Manual-follow-up notice, which means EH needs something done by hand.

**Link notice**:
The admin-channel line saying a Pre-existing employee is now a Linked employee: their Payroll ID was set, and, by name only, what was sent from Connecteam because it changed since their Baseline ("Sent from Connecteam: Job title", ADR-0014). Posted in place of the Admin success notice. When nothing was sent, the employee gets no Success message.
_Avoid_: link confirmation, welcome

**Can't-link alert**:
An admin-channel message saying a link the admin confirmed in the link stage can't be made, why, and what to do. The person stays unlinked, and their Connecteam edits wait until they link. Posted once per person, EH employee and reason, then not again for a week unless the link stage is saved again with them on the Link list (with or without a change); the weekly status digest lists them as Broken meanwhile.
_Avoid_: System alert (that's for failures nobody but the integrator can fix), Payroll ID alert

**Bulk summary**:
One admin-channel message counting the rest of a burst of Existing-match, Link, Can't-link or first-sync Admin success notices, in place of one each (ADR-0013). The first 3 of a kind within 10 minutes go out as usual; each notice after that is **rolled up**: claimed, but counted in the summary instead of sent. A count only, never names.
_Avoid_: digest (that's the weekly status digest), batch notice

**Leave balance**:
How much of one leave type a person has, as EH holds it. EH doesn't take approved leave off it until the pay run is finalised.
_Avoid_: entitlement, accrual (one addition to a balance, not the balance)

**Committed leave**:
Approved leave that EH hasn't yet taken off the Leave balance: approved EH leave not yet in a pay run, leave in a pay run that isn't finalised, and upcoming leave approved in Connecteam by mistake that EH doesn't have.
_Avoid_: pending leave (that means not yet approved), booked leave

**Mirrored balance**:
What a person sees for a leave type in Connecteam: their Leave balance less their Committed leave, never below 0. A copy, never the source of truth: the next Balance refresh overwrites it.
_Avoid_: Connecteam balance (as if it were authoritative)

**Balance refresh**:
Working out a person's Mirrored balances from EH and, when they differ, setting them in Connecteam. Runs for one person when EH reports a change to their leave, and for everyone hourly. Off unless the client turns it on (ADR-0017).
_Avoid_: balance sync (a Sync goes from Connecteam to EH, see Sync)

**Leave-not-in-EH alert**:
Admin-channel message, once for each request, when time off is approved in Connecteam but EH has no leave for it. It won't be paid as leave until someone enters it in EH, or declines it in Connecteam.
_Avoid_: missing leave alert

**Leave balances alert**:
Admin-channel message, once a day at most, when Balance refreshes used up their retries. Separate from the System alert, which is about the Sync.
_Avoid_: System alert

**Saved settings**:
This client's own settings as kept in the sync's database: the field map and the Leave type mapping, which the sync runs on, and a copy of the field check's choices, which it doesn't read. `npm run save-settings` saves them from the files in `clients/self/`. Until one is first saved, the sync uses the copy built into it (ADR-0019). Never anything about a person.
_Avoid_: config (that also means the deploy's own values), database settings

**Release**:
One numbered version of the sync and the control panel that a client can install without Git: the built files, plain notes, and the integrator's signature. Made from one commit on `main` (ADR-0020). An **urgent** release is one the client should install soon; nothing installs by itself either way. Not the same as releasing the rest of a Linking trial.
_Avoid_: build, package, version (on its own)

**Release key**:
One of the two keys the integrator can sign a Release with: the one in use, and a spare kept somewhere separate. A client's control panel trusts both. Only the integrator holds them.
_Avoid_: deploy key, signing certificate

**Leave type mapping**:
The per-client list pairing one Connecteam time-off policy type with one EH leave category, both in hours. A leave type not on it is never touched.
_Avoid_: policy mapping, category map

**In-scope fields**:
Everything the employee can enter in the onboarding pack: personal, address, emergency contact, structural fields EH needs (name, start date, employment type, job title), **and** tax file number, bank account(s), superannuation, and tax-declaration answers. All flow Connecteam → EH via the API — no EH self-setup (see ADR-0001). Pay rate / award / classification stay a manual EH task for v1.

**EH self-setup**:
EH Payroll's `initiateselfservice` wizard. Considered and rejected — see ADR-0001. Not used.

**Rehearsal deployment**:
A second, independent clone-and-deploy of this repo — its own Cloudflare
Worker/D1/queues, its own brand-new Connecteam and Employment Hero accounts —
used to walk the setup wizard and `RUNBOOK.md` exactly as a real client would,
before ever running them with an actual client. Kept running afterward,
reusable for the next feature or client rather than torn down after one use.
See ADR-0006.
_Avoid_: staging, sandbox, test environment (too generic — this specifically
means rehearsing the client-facing *setup* flow from scratch, not just a place
to run automated tests)
