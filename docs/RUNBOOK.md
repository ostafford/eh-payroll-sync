# Deployment runbook — Connecteam → Employment Hero Payroll sync

This integration is **self-hosted**: the client runs it on **their own Cloudflare
account**, one deployment for their business. Everything client-specific is
external config (`wrangler.jsonc` vars, Cloudflare secrets, and
`clients/self/field-map.json`) — **no code changes**.

Glossary terms — **custom publisher**, **alerts channel**, **Correction message**,
**Manual-follow-up notice**, **System alert**, **Onboarding pack**, **Sync** — are
defined in [`../CONTEXT.md`](../CONTEXT.md).

---

## Who does what

| | |
|---|---|
| **Client's technical person** | Runs this document / the wizard. Owns the Cloudflare account and the deployment from then on. |
| **Integrator** | Joins a one-time ~1 hr onboarding call: helps create the Connecteam objects and API keys, watches the wizard run, confirms `/health`. Never holds the client's credentials or deploys for them. |
| **Client's HR / payroll admins** | No setup role. After go-live they action the message types (see [Operations](#day-to-day-operations)). |

The whole of steps 1–7 is driven by **`scripts/setup-wizard.sh`** — it opens each
page, captures every value, provisions D1 + Queues, pushes the secrets and
deploys. The sections below are the reference the wizard follows; read them once,
then run the wizard.

Each run is saved as **`setup-wizard-<date>-<time>.log`** in the repo folder
(git-ignored, readable only by you): plain text, with every API key and secret
from `.dev.vars` replaced by `[redacted]`. The screen clears at every stage, so
this is the way to look back or to send the integrator what happened. It is only
written when the wizard runs in a real terminal (it uses `script`).

The wizard runs Cloudflare's `wrangler` quietly and shows one line per step
("✓ Database created", "✓ Deployed: …"). Wrangler's full output goes to
**`setup-wizard-<date>-<time>-wrangler.log`** beside it, and the last lines of
any failure are shown on screen. On a fresh install, the database's setup
steps are applied without asking (wrangler's own confirm defaults to yes when
run non-interactively, and an empty database has nothing to lose). On a
re-run with a pending update, the wizard warns that syncing may pause for a
few seconds and asks first.

---

## Prerequisites

**Accounts**

- **Employment Hero Payroll** (AU) with API access, and a **single** employing entity.
- **Connecteam** with the **Onboarding** feature and an **approval step** in the pack.
- A **Cloudflare account on the Workers Paid plan** (~$5/month). Cloudflare
  **Queues** — which the sync pipeline uses — is not available on the free plan.
  D1, Workers and Cron triggers are covered by the free allowances; Queues adds a
  small per-operation cost on top of the $5.

**Assumptions baked into v1**

- Employees enter **APRA** super (USI + member number); the sync writes a single
  fund at 100% allocation. SMSF is surfaced as a Manual-follow-up notice, not synced.
- Awards / pay rates / **pay-run defaults** are set up in Employment Hero by a
  payroll admin — the sync never sets them. Until an admin does, EH reports the
  new record as **`Incomplete`** and the sync raises a **Manual-follow-up
  notice** to the alerts channel (it is *not* sent to the employee as a
  Correction). See [Verify & go live](#7-verify--go-live). If the whole company
  is on **one flat pay rate**, the opt-in `employmentHero.defaults` block can
  stamp the complete pay-run set — pay schedule, primary location, pay category,
  rate, rate unit (plus optional hours / award), all **by name** — on every
  record; EH rejects a partial set, so it's all or nothing. Field names and
  probe results are in [`eh-pay-defaults.md`](./eh-pay-defaults.md).
- Onboarding-pack approval is a real step (the initial Sync fires when a pack
  first reaches `status: completed`). **Re-approving** a pack is *not* a reliable
  way to force a resync — see [Operations](#re-syncing-an-employee).

**Local tools** (on the machine doing the deploy)

- Node 20+ and npm
- `git`, `curl`
- `npx wrangler` (installed automatically by `npm install`)

---

## 1. Get the code

```bash
git clone <this-repo> eh-payroll-sync
cd eh-payroll-sync
npm install
```

One clone = one client. The deployment loads `clients/self/field-map.json`
automatically; `FIELD_MAP_CLIENT` is left blank. That file is this client's
own, so git ignores it: `npm install` copies in a placeholder for the code to
build with, and `discover` (step 4) replaces it. The sync runs on the copy of it
saved in its own database (§4, "Save it for the sync"). (The `clients/` folder and
`src/mapping/registry.ts` only matter if you ever run several clients from one
deployment.)

---

## 2. Connecteam setup

The Worker cannot create these — a human makes them in the Connecteam UI and the
wizard captures the IDs. The integrator usually drives this part of the call.

### 2a. API key
Integrations → API Keys. Create a key with **read** on users + onboarding and **write** on
chat. During setup it also needs **write on custom fields**: the wizard creates
the missing fields (2f) and the award dropdown (§3). → **`CT_API_KEY`**
(Cloudflare secret).

### 2b. Custom publisher — *the sender of every message*
Settings → Custom Publishers → create one named **"Employment Hero Sync
(Automated)"**. Note its **publisher ID**.

- **What it is:** a named non-human sender that the Connecteam chat API can post as.
- **What it's for:** the sync sends three kinds of message — the **Correction
  message** to an employee, and the **Manual-follow-up notice** + **System alert**
  to the alerts channel — and *all three* are sent as this one publisher, so they
  read as "from the payroll sync", not from a colleague.
- **Why this way:** the chat API can only post as a real user or a custom
  publisher. A custom publisher means no staff member's name is attached to
  automated payroll messages, and the sender can't leave the company.
- **Why "(Automated)":** the sender name is what shows on a phone notification,
  before anyone opens the message. Messages to a person also end with a closing
  line saying they were sent automatically (`messages.automatedNote` in
  `field-map.json`, below), so it's clear both before and after opening.

→ **`CT_CUSTOM_PUBLISHER_ID`** (`wrangler.jsonc` var).

### 2c. Alerts channel — *where admin-facing messages go*
Chat → create a channel named e.g. **"EH Sync Alerts"**. Add the payroll admins
who should action alerts. The wizard lists channels via `GET /chat/v1/conversations`
so you can pick its ID.

- **What it is:** a normal Connecteam chat channel.
- **What it's for:** it receives the **Manual-follow-up notice** (data synced but
  a payroll admin must finish something by hand — non-resident tax scale, SMSF
  super, `INTERNATIONAL` address) and the **System alert** (a Sync that
  dead-lettered — Employment Hero outage, auth failure, a bug — or an address EH
  may have blanked). The **Correction
  message** does *not* come here — it goes straight to the employee who entered
  the bad data, and to their **Direct manager** on the third failed attempt in a row.
- **Why a channel, not per-admin DMs:** admins join or leave the channel in the
  Connecteam UI with no config change and no redeploy. A DM list would have to
  live in config and be edited every time the payroll team changes.

→ **`ADMIN_CONNECTEAM_CHANNEL_ID`** (`wrangler.jsonc` var).

### 2d. Onboarding pack
The pack employees complete (HR & Skills → Onboarding), with an approval step.
The wizard lists packs via `GET /onboarding/v1/packs`.
→ **`CT_ONBOARDING_PACK_ID`** (`wrangler.jsonc` var).

### 2e. Webhook secret
The wizard generates a random 32-byte hex string. The same value is given to
Connecteam when the webhook is registered (step 5). → **`CT_WEBHOOK_SECRET`**
(Cloudflare secret).

### 2f. Custom fields
The sync reads 27 custom fields (`docs/connecteam-field-checklist.md`; the award
dropdown is §3). The field check shows one table: each field the sync needs,
the client's Connecteam field for it, and a status (matched by name, missing,
wrong type, options to map, more than one match…), grouped by area. The **EH
External ID** row has its own block at the top: it's how each person is matched
between the two systems. It keeps its row number (5). The check then
offers to fix each problem in turn, or change any row by number: pick another
field, use the profile name (legal-name fields only), create one, skip it
(optional fields only), or map dropdown options. Finishing saves every match by
field ID. The wizard then creates any field picked as "create", with the right
type, dropdown options and permissions:

```bash
npm run field-check                  # the table, then fix / change; saved to clients/self/field-picks.json
npm run field-check -- --check-only  # just the table, with why + how to fix each problem
npm run create-fields -- --dry-run   # list what's missing
npm run create-fields
```

Not in a terminal (piped), `field-check` acts like `--check-only` and asks
nothing. It exits `2` when a required field is missing, the wrong type, not yet
picked (more than one match, or the picked field was deleted) or still to be
created; the wizard won't continue until it's fixed.

Picks are saved by Connecteam field ID, and `field-check`, `create-fields` and
`discover` all read them before matching by name, so all three use the same
field. A field the client already has under their own name (e.g. "Tax File Number"
for "TFN") is matched and left alone, so re-running never duplicates one. A
field picked for one thing is never a name match for another, so no field feeds
two. A re-run shows everything as "confirmed" and needs only Enter.

Super is all four fields or none (#117): the sync's super rule needs the USI,
ABN, fund name and member number together. Skipping any one asks "Skip super
entirely?". Yes skips all four, and the field map then has no super rule, so
super is entered in Employment Hero by hand for every employee. A hand-edited
`field-picks.json` that skips some super fields but not all is rejected.

For a picked dropdown whose options aren't all values EH takes (e.g. Employee
Status `Full-time | Volunteer`), the check asks what each option sends: an EH value,
or "not synced" (the employee is sent a Correction naming their answer; the check
shows the exact message first). For Employee Status there's also "leave these
employees out": no EH record and no message, for a type not paid through payroll
(`rules.exclude`, `docs/field-mapping.md`). Tax questions map to
Yes / No the same way. The choices are saved with the pick, go into the draft
field map, and `discover` writes them into a field map it kept.

**Rehearse the field check without an account.** `--fields-file` reads saved field
definitions instead of calling Connecteam, and keeps the choices in a scratch
file in the system temp folder (never `clients/self`). The bundled file is a
made-up setup (#112): `(OLD)` duplicates, renamed tax questions, and
options EH doesn't take.

```bash
npm run field-check -- --fields-file test/fixtures/renamed-fields.json
```

Delete the scratch file it names at the top to start over.
**Then attach each new field to the onboarding pack in the Connecteam UI** (no
API for that); the script prints the exact list. A field not in the pack is
never asked, so it is always blank.

---

## 3. Employment Hero Payroll setup

1. Create an API key (My Account → Security → API Key) → **`EH_API_KEY`** (Cloudflare secret).
2. **Disable the employee self-setup email** for the business (Payroll settings →
   employee onboarding). The sync creates and completes the record via the API;
   the setup email would confuse employees.
3. The structural IDs are discovered for you in the next step:
   - `businessId` — `GET /api/v2/business` → **`EH_BUSINESS_ID`**

   Pay schedule and location are no longer deployment vars (issue #26). The
   wizard's Pay-run settings stage names them in `employmentHero.defaults`
   (§4); skip it and every record lands `Incomplete` on the pay-run axis and a
   payroll admin finishes it by hand, unchanged.
4. **Award (if the business pays under one).** Install the award(s) in EH (a
   payroll and legal decision, so manual), then import its classifications
   into Connecteam:

   ```bash
   npm run provision-classification-field
   ```

   This creates the admin-only Connecteam dropdown **EH Pay Rate Template**
   with every EH classification as an option (the wizard's Award
   classifications stage runs it). Admins then pick each employee's
   classification on their Connecteam profile. It is mapped to the sync by the
   Pay-run settings stage (§4) when you choose "Award classification".

---

## 4. Field map

The wizard runs this; here is what it does.

```bash
npm run discover -- --client self
```

Reads every custom-field **definition** (name, type, ID) in the client's
Connecteam account and the Employment Hero structural IDs, then writes the
files below. It works on a fresh onboarding pack that nobody has filled in yet. Definitions
cover the whole account, and the API can't tell which fields are attached to
the pack, so confirm that in the Connecteam UI.

- **`clients/self/field-map.json`** — a schema-checked draft mapping. It replaces
  the placeholder `npm install` copied in, but **never** a
  map already set up for this account (same Connecteam pack + EH business):
  then it writes `field-map.draft.json` beside it (git-ignored) and prints what
  differs, so tuning such as pay-run defaults and the award field is kept.
- **stdout** — a configuration checklist: every var and secret with the
  discovered value or a `TODO` and where to find it.

It writes field **names** and IDs only — never an employee value.

**Then tune the draft.** Open `clients/self/field-map.json` and:

- Check **every** mapped `customFieldId` against the client's real fields.
- Resolve any `TODO` (usually the super field IDs and `EH_*` IDs).
- Confirm the enum `map`s match the client's dropdown option text — `gender`,
  `residentialState` (incl. `INTERNATIONAL`), `employmentType`.

**Then pick the pay-run settings** (the wizard's next stage):

```bash
npm run pay-defaults -- --client self
```

Lists the client's Employment Hero pay schedules, locations and primary pay
categories and writes the chosen **names** into `employmentHero.defaults`, plus
where each employee's pay rate comes from: the award classification (offered
once the award field is mapped) or their Connecteam pay rate. EH accepts these
only as a complete set, so "Skip" leaves the map untouched and payroll sets pay
in EH by hand (records stay `Incomplete`). One value applies to every employee
(per-employee settings: #75). Re-run it any time; Enter keeps the current
choice. On a live sync, then run `npm run save-settings` ("Save it for the sync" below).

> **A default only fills a blank (#102).** These settings go on every new
> employee, and fill any that are blank on an existing one. They never replace
> a value EH already has. So a payroll admin can change one employee's pay
> schedule or location by hand in EH, and it stays changed after their next
> profile edit. It also means that changing a default here does **not** move
> existing employees. Change those in EH. The award classification and a
> Connecteam pay rate are different: they come from each employee's own
> Connecteam profile, and sync on every edit.

**Check the map while you tune it:**

```bash
npm run validate-field-map -- --client self
```

It checks only the map against the schema the Worker uses, and lists each
problem by path (for example `rules.taxDeclaration.claimTaxFreeThreshold:
Required`). The wizard's "Field map" stage runs it and loops until it passes.

`npm test` doesn't read this map: the tests use a fixed copy
(`test/fixtures/demo-field-map.json`), so they pass the same on every clone.
The deploy checks the real map (§5, "Where the deployment's values live").

**Save it for the sync to use:**

```bash
npm run save-settings
```

The sync runs on the field map saved in its own database, not on the file
(ADR-0019). This says what differs from the saved one, then saves the file. A live
sync uses it from its next run, so check the map first. No deploy is needed, and a
deploy alone doesn't change a map that was saved before. It also saves the
field check's choices, and the leave types when leave balances aren't off.
On a first setup the wizard does this just before it deploys.

- `npm run save-settings -- --check` only says what differs.
- `npm run save-settings -- --to-files` copies the saved ones to this computer,
  such as a new one. Each file it replaces is kept beside it as
  `<name>.<time>.local.json`.

**Back up the finished map** with `.dev.vars` and `clients/self/field-picks.json`
(the field check's choices). Git ignores all three, so none is on GitHub. Once
saved, the map and the choices can be copied back from the sync's database with
`--to-files`. `.dev.vars` can't, and everything here needs it.

---

## 5. Cloudflare deploy

The wizard does all of this. Manual equivalent:

```bash
# Log in to the CLIENT's account
npx wrangler login
npx wrangler whoami          # confirm it's the right account
# A brand-new account has no workers.dev subdomain, and the deploy can't
# register one unattended: this checks, and registers one if there's none
npm run workers-subdomain

# Provision (one D1 database, two queues)
npx wrangler d1 create eh-payroll-sync
#   → add the returned id to .dev.vars as  D1_DATABASE_ID=<id>
npx wrangler queues create eh-payroll-sync-queue
npx wrangler queues create eh-payroll-sync-dlq

# Vars - in .dev.vars (git-ignored), NOT in wrangler.jsonc:
#   EH_BUSINESS_ID, CT_ONBOARDING_PACK_ID, CT_CUSTOM_PUBLISHER_ID,
#   ADMIN_CONNECTEAM_CHANNEL_ID; optional STATUS_DIGEST_DAY (blank = Monday),
#   INTEGRATOR_ALERT_URL, INTEGRATOR_CLIENT_ID. Then build the deploy config:
npm run deploy:config -- --check-live
npx wrangler d1 migrations apply eh-payroll-sync --remote --config wrangler.deploy.json

# Secrets
npx wrangler secret put CT_API_KEY --config wrangler.deploy.json
npx wrangler secret put EH_API_KEY --config wrangler.deploy.json
npx wrangler secret put CT_WEBHOOK_SECRET --config wrangler.deploy.json
# Optional: a dedicated bearer token for GET /status and POST /status/digest
# (see "Sync-status roster" below). Unset falls back to CT_WEBHOOK_SECRET.
npx wrangler secret put STATUS_TOKEN --config wrangler.deploy.json

# First deploy only: settle the Link list before anything goes live (ADR-0012).
# The first sweep syncs every pack already approved.
npm run link -- --before-deploy

# Verify, then deploy
npm run typecheck && npm test
npm run deploy
curl https://<worker>.workers.dev/health
```

### Where the deployment's values live

`wrangler.jsonc` is the **template**, the same for every client: its vars are
blank and its `database_id` is a placeholder. **Don't put real values in it,
and don't deploy it directly.** Each deployment's own values live in the
git-ignored `.dev.vars` (the wizard writes them; `D1_DATABASE_ID` is the
database). `npm run deploy` runs `scripts/deploy-config.ts`, which builds
`wrangler.deploy.json` (also git-ignored) from the two, then deploys that.

Why: values kept in the tracked `wrangler.jsonc` were silently reset to the
blank template by ordinary git use (a branch switch, a discard, a pull), and a
plain `wrangler deploy` then pushed blank settings and a dead database id to
the live Worker. A file git ignores can't be reset that way.

The field map, `clients/self/field-map.json`, is git-ignored for a related
reason. If git tracked it, a client who committed their tuned map would split
their history from the repo's, and `git pull --ff-only` in
`scripts/update.sh` would refuse every update after that. The field check's
choices, `clients/self/field-picks.json`, are ignored the same way, and so is
the leave type mapping, `clients/self/leave-types.json` ("Leave balances").
The sync runs on the copies saved in its database (§4, "Save it for the sync").
`npm run deploy` saves any that were never saved. It never replaces a saved one:
if a file differs, it says what differs and carries on.

Before a deploy changes anything, `deploy:config --check-live` refuses when:

- `.dev.vars` is missing the database id or a required var (it names each);
- the field map is missing, invalid, or still the placeholder `npm install`
  copied in (that one is a valid map, but its field ids are made up, so the
  Worker would run and sync nobody right);
- that database isn't on the Cloudflare account wrangler is logged in to
  (wrong account, or a stale id);
- the deploy would point the live Worker at a **different** database
  (`--allow-database-change` for a deliberate move).

It lists, without blocking, any setting the deploy would change on the live
Worker. A raw `npx wrangler deploy` of the template fails on its placeholder
`database_id`. Any other remote command that looks up the database by name
(`d1 migrations`, `d1 export`, `d1 execute`) also takes
`--config wrangler.deploy.json`.

The Worker's URL is a free `*.workers.dev` address by default — nothing to set
up. To serve it from the client's own domain instead, add a route / custom domain
in `wrangler.jsonc` (needs the domain on Cloudflare); the webhook URL in step 5
changes accordingly.

`/health` must return **`200`** with `d1: "ok"` and `fieldMap: "ok"`.
`config.fieldMapClient` should read `"self"`. The `ops` block is explained in
[Operations](#day-to-day-operations).

---

## 6. Register the Connecteam webhook

Needs the deployed URL, so it comes after deploy. The wizard does this in its
last stage; the manual equivalent is below.

To run that stage alone on a live deployment (the wizard stopped after the
deploy, say, or the secret changed), run `./scripts/setup-wizard.sh --stage
webhook` (#195). It takes `CT_API_KEY` and `CT_WEBHOOK_SECRET` from
`.dev.vars`. It checks the built config against the live Worker. It reads the
Worker's address from the account's workers.dev subdomain
(`npm run workers-subdomain -- --print-url`) and checks that `/health` answers
there. Then it registers or updates the webhook exactly as the full wizard
does. It exits non-zero if anything is still left to do by hand.

**It must be done via the API, not the Connecteam UI.** The webhook's signing
secret (`secretKey`) can only be set through `POST /settings/v1/webhooks` — the
UI has no field for it — and the Worker rejects every delivery that arrives
without a matching secret with `401`. A UI-created webhook will therefore never
work.

```bash
set -a; source .dev.vars; set +a          # CT_API_KEY, CT_WEBHOOK_SECRET
curl -sS -X POST "https://api.connecteam.com/settings/v1/webhooks" \
  -H "X-API-KEY: $CT_API_KEY" -H "content-type: application/json" \
  -d '{
        "name": "EH Payroll Sync (profile updates)",
        "url": "https://<worker>.workers.dev/webhook",
        "featureType": "users",
        "eventTypes": ["user_updated"],
        "secretKey": "'"$CT_WEBHOOK_SECRET"'"
      }'
```

A `200` with `data.id` means it is registered. List them any time with
`GET /settings/v1/webhooks`; the webhook's `isDisabled` must be `false`.

**Register once.** A second `POST` adds a second webhook (each edit is then
delivered twice). To change the secret or turn it back on, update the existing
one instead:

```bash
curl -sS -X PUT "https://api.connecteam.com/settings/v1/webhooks/<id>" \
  -H "X-API-KEY: $CT_API_KEY" -H "content-type: application/json" \
  -d '{"secretKey": "'"$CT_WEBHOOK_SECRET"'", "isDisabled": false}'
```

The wizard does this for you on a re-run (#82). It keeps the secret already in
`.dev.vars`, updates a webhook that already points at the Worker instead of
adding one, and offers to delete any extras. A fresh clone has no
`.dev.vars`, so it generates a new secret. Its deploy pushes that to the Worker
and its webhook stage updates Connecteam to match. Between the two, a few
minutes apart, edits are rejected (`401`). Approvals are unaffected, because
the sweep doesn't use the webhook.

> **Confirm the first delivery.** The wizard's last stage prints the registered
> entry and then offers a live check: edit any mapped field on a test profile
> and it polls `/health` for ~90 s. `ops.webhookAccepted` going up means
> Connecteam is delivering and the signature verifies; `ops.webhookRejected`
> going up means a delivery arrived but its `secretKey` doesn't match
> `CT_WEBHOOK_SECRET` (run `./scripts/setup-wizard.sh --stage webhook`, or `PUT` the secret as above). Nothing after 90 s
> usually means a wrong URL, a disabled webhook, or an unmapped field — inspect
> with `npx wrangler tail --format pretty`. If the wizard says it couldn't read
> `/health` at any point, it doesn't know whether the delivery arrived: check the
> count yourself once `/health` answers.

> **Signature scheme (confirmed against a real delivery, #22).**
> Connecteam webhook `webhookVersion: 1` does **not** sign the body. It sends the
> registered `secretKey` verbatim in the **`x-webhook-secret`** header.
> `src/connecteam/signature.ts` `DEFAULT_SCHEME` reflects this
> (`mode: "shared_secret"`). An `hmac` mode is kept in that file for a future
> signed version; switching needs only a new `DEFAULT_SCHEME`, not route changes.

> **Delivery volume.** Connecteam fires one `user_updated` delivery **per changed
> field**, so a single profile edit arrives as a burst (you'll see several
> `202`s in the logs). The queue consumer coalesces a burst for one user into a
> single Sync — no duplicate messages or record writes.

---

## 7. Verify & go live

| Path | Test | Expected |
|---|---|---|
| Approval | Approve a test employee's Onboarding pack | They appear in Employment Hero within ~1 min (the sweep runs every minute). **On a first deploy, allow up to 15 min**: Cloudflare can take that long to start a new Cron Trigger. Until `ops.lastSweepOkAt` on `/health` shows a time, the sweep hasn't run yet; the wizard offers to wait for it. If the wizard says it couldn't read `/health` at any point in that wait, it doesn't know whether the sweep ran: look yourself once `/health` answers |
| Edit | Change that employee's **Legal Surname** (or another synced custom field) in Connecteam | Their EH record updates (via the `user_updated` webhook — step 6). Don't test with the profile *First name*: it doesn't sync (see below) |
| Correction | Enter a deliberately bad BSB | The employee gets a **Correction message** from the custom publisher |
| Follow-up | Set a test employee to non-resident | A **Manual-follow-up notice** appears in the **alerts channel**; the Sync still completes |
| Incomplete | Sync an employee who has **no award / pay-run defaults** in EH | The record is created but EH marks it `Incomplete`; a **Manual-follow-up notice** ("a payroll admin needs to finish setup … pay-run defaults / award / pay rate") goes to the alerts channel — **not** to the employee. A payroll admin sets the award in EH; the record then reads `Complete`. |

> **EH uses the Legal First Name / Legal Surname. Changing the profile name
> doesn't change payroll.** The *First name* and *Last name* on a Connecteam
> profile are the employee's **preferred** name, and are deliberately not synced.
> EH's first name and surname come from the **Legal First Name** and **Legal
> Surname** custom fields (the ATO needs the legal name). Editing the profile
> name still fires the webhook, but leaves EH unchanged. That's expected, not a
> bug. To change a name in payroll, edit the Legal field.

`INTERNATIONAL` address and SMSF super (fund ABN, no USI) also produce a
Manual-follow-up notice. When several apply at once (e.g. a non-resident whose
record is also `Incomplete` for pay-run defaults) they are listed together in a
single notice.

> While a record stays `Incomplete`, every later profile edit re-runs the sync
> and would re-post the same notice. The channel gets it **once per ~12 hours per
> employee per reason-set** — a notice whose reasons actually change (e.g.
> non-resident newly added) still posts straight away, and the audit log
> (`sync_log`) still records every attempt.

> A non-resident for tax who *also* answered "yes" to the tax-free threshold is a
> contradiction EH rejects — the sync catches it first and sends the employee a
> Correction ("set that answer to No"), not a follow-up.

**Go live:** existing approved employees flow in over the next few minutes via the
sweep, throttled (~20/minute). Confirmed pairs on the Link list link only once
you start the trial in the link stage, then release the rest (ADR-0018). Watch `/health` and the alerts channel. If
anything looks wrong, pause it with the **Emergency stop** (Day-to-day
operations, below) before investigating.

---

## 8. Grant the integrator scoped Cloudflare access (recommended)

So the integrator can diagnose and fix problems on the client's deployment
without a screen-share every time.

1. Cloudflare dashboard → **Manage Account → Members → Invite**.
2. Invite the integrator's Cloudflare email.
3. Role: **Workers Admin** (or a custom role limited to Workers Scripts, D1,
   Queues and Logs — nothing account-wide).
4. The client can change the role or **remove the member** at any time from the
   same page. It is the client's grant, not the integrator's ownership.

Without this, the only support routes are a screen-share or the client running
`scripts/update.sh` under instruction.

### What the integrator does with it (no `.dev.vars` needed)

The client keeps `.dev.vars` and their field map; the integrator never holds
either. Everything below works with the Cloudflare membership alone:

| What | How |
|---|---|
| Health | `curl https://<worker>.workers.dev/health`: public, no login. `version` is the short code of the commit the copy was deployed from: open `https://github.com/ostafford/eh-payroll-sync/commit/<version>` to see it. The copy has everything merged up to that commit and nothing merged later. `unknown` means the deploy couldn't read a commit; no `version` at all means the copy is from before this was added (#272). Edits made on the client's computer and never committed don't show |
| Emergency stop / resume | `npx wrangler queues pause-delivery eh-payroll-sync-queue` (`resume-delivery` to undo); see [Emergency stop](#emergency-stop) |
| Live logs | `npx wrangler tail eh-payroll-sync`, or the dashboard: Workers & Pages → eh-payroll-sync → Logs |
| Database | Dashboard → D1 → `eh-payroll-sync` → Console, read-only queries only |
| Queues / dead letters | Dashboard → Queues: the backlog, and anything in `eh-payroll-sync-dlq` |

Log wrangler in with the email the client invited, and check
`npx wrangler whoami` shows the client's account before a pause: with access to
several accounts, wrangler asks which one.

`GET /status` (the per-person roster) needs the client's status token, so the
client runs it and sends the output; `/health` gives the counts without it.

**Updates stay with the client.** A deploy builds its config from `.dev.vars`
and the client's field map, which only the client has. The integrator changes
the repo and merges to `main`; the client runs `./scripts/update.sh`, with the
integrator on a call. Deploying from the integrator's machine would need copies
of both files.

---

## 9. Optional: integrator telemetry

Off by default. When set, the Worker also sends the integrator a copy of each
**System alert** (deduped to once per employee per hour) and a once-a-day
`/health` summary, so the integrator learns about a problem before the client emails.

- `INTEGRATOR_ALERT_URL` (`wrangler.jsonc` var) — the deployed URL of the
  integrator's relay (`integrator-relay/` in this repo, deployed once by the
  integrator — see its README).
- `INTEGRATOR_ALERT_SECRET` (Cloudflare secret) — sent as `x-eh-sync-secret`;
  must equal the relay's `RELAY_SECRET`.
- `INTEGRATOR_CLIENT_ID` (`wrangler.jsonc` var) — a short slug for this client
  (e.g. `acme`); the relay keeps one GitHub issue per client keyed on it.

The payload is **ids, outcomes and counts only** — `{ kind: "system_alert",
client, ctUserId, reason, at }` or `{ kind: "health", client, ok, d1, fieldMap,
ops, at }` — and is passed through `src/redact.ts` regardless. Leave
`INTEGRATOR_ALERT_URL` blank to disable.

---

## Day-to-day operations

### Emergency stop

Use this when the sync is doing something wrong and must stop **now**: the wrong
person's record being written, bad values landing in EH, a flood of messages.
One command, run from the repo folder, logged in to the **client's** Cloudflare
account (check with `npx wrangler whoami` first; with access to several
accounts, wrangler asks which one):

```sh
npx wrangler queues pause-delivery eh-payroll-sync-queue
```

**What stops:** every EH write and every message the sync sends (Correction,
success, Manual-follow-up, System alert), within seconds. They all happen in
the queue consumer, and a paused queue delivers nothing to it.

**What keeps running, safely:** Connecteam webhooks and the approval sweep keep
adding jobs to the queue. Cloudflare holds them; nothing is lost while paused.
The daily recheck, the weekly digest and the "trial finished" message still post
to the alerts channel; none of them writes to EH. `/health` keeps answering, and `ops.queueBacklog` climbs as jobs
wait: that's expected while paused.

**Resume** once the cause is fixed. The held jobs then run in order:

```sh
npx wrangler queues resume-delivery eh-payroll-sync-queue
```

`ops.queueBacklog` on `/health` should fall back to `0` within a minute or two.

This doesn't stop leave balances, which have their own queue. To stop them too,
see "Stopping them in a hurry" under [Leave balances](#leave-balances).

> **Resume within 4 days.** A held job still expires at the queue's message
> retention period, Cloudflare's default of 4 days. A profile edit that expired
> is caught up by the employee's next edit. A first-time **approval** that
> expired is not: the sweep recorded it when it queued the job and won't queue
> it again, so re-sync that employee by hand ("Re-syncing an employee" below).
> Never purge the queue (`wrangler queues purge`): it deletes the held jobs on
> the spot.

Verified on the demo deployment 2026-10-29 (pause and resume both took
effect). Holding and expiry are from Cloudflare's Queues docs.

### When the field map can't be used

The alerts channel says "The sync has stopped, because its field map can't be
used", at most once a day, and `/health` answers `503` with the reason in `fieldMap`.
The map saved in the sync's database is missing or broken. Nothing is sent to EH
until it's fixed, rather than sending details by the wrong map.

**Fix it** from the repo folder on the computer with the client's files. Check
the file first, as the sync starts on it at once:

```bash
npm run validate-field-map -- --client self
npm run save-settings
```

`fieldMap` on `/health` is then `ok`.

**What waited:** new approvals are picked up within a minute or so. Profile edits
that were already waiting follow at their next try, which can be up to 12 hours
later. To send one sooner, save that person's profile again in Connecteam. An edit
that waited about 17 hours is given up, with a System alert naming the person:
save their profile again.

### Monitoring — `GET /health`

| Field | Meaning | Watch for |
|---|---|---|
| `d1`, `fieldMap` | core config: the database, and the field map the sync runs on | anything other than `ok`. For `fieldMap`, see [When the field map can't be used](#when-the-field-map-cant-be-used) |
| `ops.queueBacklog` | Sync jobs sent but not yet acked or dead-lettered | a number that only grows |
| `ops.deadLettered` | jobs that exhausted their retries | anything `> 0` |
| `ops.lastSweepOkAt` | ISO time the approval sweep last completed cleanly | more than a few minutes stale |
| `ops.webhookAccepted` | `user_updated` deliveries accepted (`202`) | still `0` long after go-live = the webhook isn't reaching the Worker |
| `ops.webhookRejected` | `user_updated` deliveries rejected (`401`) | anything `> 0` = a `secretKey` mismatch |
| `ops.ready` / `ops.waitingEmployee` / `ops.waitingAdmin` / `ops.broken` | sync-status roster counts — see below | `waitingAdmin` or `broken` staying above `0` for a while |
| `ops.leftOut` | employees left out of the sync by choice (`rules.exclude`, e.g. Employee Status `Volunteer`, or one by one): nothing sent, no message | nothing to act on; a jump nobody expected = check `npm run person` and the field map's `rules.exclude` |
| `ops.linked` / `ops.held` / `ops.pendingLinks` | Linked employees, Held employees, and links confirmed in the link stage but not made yet (the Link list). People the sync has found archived in Connecteam aren't in `held` or `pendingLinks` until they're unarchived | counts only, never an alert; `held` staying above `0` = resolve them in the setup wizard's link stage |

Full request / queue / sweep detail is in the Cloudflare **Workers Logs** for the
Worker — one JSON line per event, every line passed through `src/redact.ts` first.

### External health watch

`/health` is also checked from outside the Sync, because the Sync's own
**System alert** is sent over Connecteam chat — so a broken `CT_API_KEY` silently
breaks the alert about itself too (this happened for real: ~15h of failed sweeps
with no notice, see §14 of the deployment history). Neither watch below holds
`CT_API_KEY` or `EH_API_KEY`.

**The one to rely on: the health-watch Worker.** [`health-watch/`](../health-watch/README.md)
is a separate Cloudflare Worker (`eh-payroll-sync-health-watch`) that checks
every 10 minutes and posts to a chat webhook. Its README has the setup. Its
`HEALTH_URL` is in `health-watch/wrangler.jsonc`.

**The backup: GitHub Actions.** [`.github/workflows/health-watch.yml`](../.github/workflows/health-watch.yml)
makes the same checks from outside Cloudflare, and a failed run emails whoever
GitHub notifies on workflow failures for the repo (check **Settings →
Notifications → Actions** on github.com). Don't count on it: it asks for every 10
minutes, but GitHub can delay or drop scheduled runs. In November 2026 it ran 2
to 5 times a day, then not at all after 28-11-2026, with no error. Point it at a
different deployment with the repository variable `HEALTH_URL` (Settings →
Secrets and variables → Actions → Variables); it defaults to this client's `self`
Worker URL otherwise.

Both fail when any of these is true. What to do about each:

- `/health` doesn't answer, or doesn't return `200` with `ok: true`: open
  `/health` in a browser. `d1` or `fieldMap` says which part is failing.
- `ops.lastSweepOkAt` is more than 15 minutes stale: the sweep can't finish.
  Look for the error in the Worker's **Workers Logs**. If an API key was
  rejected, see [Rotating keys](#rotating-keys).
- `ops.broken` is above `0`: `GET /status` below lists who, and why.

### Sync-status roster — `GET /status`

A standing view of every employee the sync has ever touched, so an admin can
answer "is everyone I manage fully and correctly in EH, and if not, who and
why?" without opening EH per-person before a pay run.

```bash
curl -H "Authorization: Bearer $STATUS_TOKEN" https://<worker>.workers.dev/status
```

(`$STATUS_TOKEN` — or `$CT_WEBHOOK_SECRET` if `STATUS_TOKEN` was never set.)
Each entry is one of:

| State | Meaning |
|---|---|
| `ready` | Employment Hero reports the record `Complete` |
| `waiting_on_employee` | an open Correction cycle — `reasons` names the field(s), `cycleCount` counts attempts |
| `waiting_on_admin` | synced with safe defaults, but EH still needs a payroll admin to finish something by hand; or a **Held employee** — `reasons` reads "held on approval: may already be in EH as N; resolve it in the setup wizard's link stage", with "left undecided in the link stage" too when that's why, or "unlinked from EH employee N" for someone you [unlinked](#unlinking-someone) |
| `broken` | a job for this person dead-lettered — `reasons` says it isn't the employee's data, points to the System alert, and says to retry by editing their profile in Connecteam; or an identity collision — `reasons` carries the collision detail |

A **Held employee** who is then archived in Connecteam isn't `waiting_on_admin`:
the link stage hides archived people, so there's nothing to resolve. They're left
out of this list, the digest and `ops.waitingAdmin`, unless they're `broken`, which
still shows. This starts once a job finds them archived. The daily recheck runs one
for each Held employee, at most 20 a day, except a confirmed pair whose turn to
link hasn't come. If they're unarchived, the next daily recheck lists them again as
they were. Archiving changes nothing for anyone else: someone `waiting_on_admin`
for an item to finish in EH stays listed.

**Honest limit.** `ready` means EH **accepted** every value sent and reports the
record payroll-ready — not that the values are **truthful**. EH validates
format only; it never rejects a bad TFN at the API, it stores it and marks the
record `Incomplete` (see `CONTEXT.md` "Validation failure"). Human correctness
of the data stays a spot-check, not something this roster can guarantee.

A weekly digest of everyone **not** `ready` posts to the alerts channel
automatically (`STATUS_DIGEST_DAY`, default Monday, UTC) and on demand:

```bash
curl -X POST -H "Authorization: Bearer $STATUS_TOKEN" https://<worker>.workers.dev/status/digest
```

Silent but for a one-line "all clear" when everyone is `ready`. It adds count
lines, with no names, for the Link list (less anyone the sync has found archived
in Connecteam):

- "N people on the link list are waiting for approval in Connecteam": people
  marked "New hire, not this person" whose pack isn't approved yet. People left
  undecided in the link stage aren't on the list, so they aren't counted.
- "N confirmed links are waiting for you to start linking", or "… to release
  after the trial": run the link stage and answer yes (ADR-0018).

The on-demand
call answers `{"status":"sent","messages":N}`, or **502**
`{"status":"failed","sent":n,"messages":N}` if Connecteam didn't take a
message. Sending stops at the first failure, so nothing arrives with a gap;
re-run it once Connecteam is back. A failed weekly digest retries every 30
minutes for the rest of the digest day (UTC). The Worker logs
`message_send_failed` for each failure.

### The message types — who acts

| Message | Recipient | Action |
|---|---|---|
| **Correction message** | the employee (DM); + Direct manager on the 3rd failed attempt in a row | the employee fixes the named field(s) in Connecteam; **their next profile edit re-syncs** (see below) |
| **Manual-follow-up notice** | alerts channel | a payroll admin finishes the item in EH by hand — foreign / working-holiday-maker tax scale, add the SMSF, enter the overseas address, **or set the award / pay-run defaults for a record EH marked `Incomplete`** — re-posted at most once per ~12 h per employee per reason-set. Three kinds, all about a Linked employee, leave the sync as it was: they cleared a field; their super wasn't sent because EH already holds a different fund (compare the two by hand); or they added or changed a self-managed super fund (add it in EH by hand). One more goes out once: their bank account or address has been part-filled for a day, so it [hasn't been sent](#a-change-that-hasnt-reached-payroll) |
| **System alert** | alerts channel | never the employee's data: check Employment Hero / Connecteam status and the API credentials; once fixed, **edit the employee's profile in Connecteam** to sync again (or replay the job, below) — re-posted at most once per hour per employee while the fault persists. One kind is different: "may no longer hold a full residential address" means check that person's address in EH, and enter it by hand if it's blank (see below) |
| **Sync stopped** | alerts channel | "The sync has stopped, because its field map can't be used": the integrator saves a working one. See [When the field map can't be used](#when-the-field-map-cant-be-used). At most once a day while it lasts |
| **Existing-match notice** | alerts channel | "⚠️ Held…": the Pre-create check found someone about to be created who may already be in EH (ADR-0010), so **nothing was written**. It lists each possible EH employee and which keys matched or disagreed (email, TFN, name + date of birth; never the values), and "Terminated in EH" for a rehire. It also goes out for someone left undecided in the link stage, even when the check finds nobody, and says so (#264). Re-run the setup wizard's link stage and link them, or mark them "New hire, not this person". The employee gets nothing. Re-posted at most once a week for the same candidates (the weekly digest is the reminder) |
| **Can't-link alert** | alerts channel | "Can't link Name (Connecteam user N) to EH employee M.", then the reason: a link confirmed in the link stage can't be made, so **nothing was written** and they stay unlinked. It says what's wrong (a different EH External ID, already linked to someone else, their ID on another EH record, gone from EH, rejected by EH, or a chosen replace that's no longer safe), then what to do: usually re-run the setup wizard's link stage. Ids only, never an External ID. Posted once per person, EH employee and reason, then not again for 7 days; the weekly digest lists them as Broken meanwhile. Saving the link stage again, even with no change, clears that for every pair on the list, so a re-run that still blocks alerts straight away (#227) |
| **Bulk summary** | alerts channel | the rest of a burst of Existing-match, Link, Can't-link or first-sync Admin success notices (ADR-0013, ADR-0016): once 3 of one kind went out within 10 minutes (a go-live backlog, or the daily recheck), the rest are counted in one message instead, about 3 minutes after the burst ends. Held: resolve them in the setup wizard's link stage, which lists each one (`GET /status` shows them too, as `waiting_on_admin`); Linked and synced: none (`GET /status` lists each employee who synced, as `ready`). Can't link: re-run the link stage (`GET /status` lists each, as `broken`). A Link notice naming details that differ, and an Admin success notice for a fixed Correction, are always sent on their own |
| **Identity-collision alert** | alerts channel | two Connecteam people's EH records got merged into one (see below) — separate them directly in EH; re-posted at most once per hour per employee while it persists |
| **Success message** | the employee (DM) | none. Sent once on their first successful sync, and once when a Correction is fixed (naming what was fixed). Off for a client with `"messages": { "employeeSuccess": false }` in `field-map.json`, then `npm run save-settings`; on otherwise. Never sent for an ordinary edit |
| **Admin success notice** | alerts channel | none. A ✅ naming the employee at the same two moments as the Success message; skipped when the sync lands as a Manual follow-up. Off with `"adminSuccess": false` the same way; on otherwise. On go-live every existing employee syncs at once: after the first 3, the rest of the first syncs are counted in one Bulk summary |

Every Correction message ends with where to fix it: "To fix: go to
**Profile > Personal Information** and update it." Profile sections are the
client's own choice, so set `"messages": { "profilePath": "..." }` in
`field-map.json` to match their app, then run `npm run save-settings`. A long Correction drops bullets ("...and
3 more") rather than losing that line.

Every message to a person (Correction, manager escalation, Success message)
ends: "This is an automated message from the Employment Hero sync." That
default suits any client; set `"messages": { "automatedNote": "..." }` for
their own wording, or `""` for none, then run `npm run save-settings`. Admin-channel messages don't carry it.

> **Identity-collision alert.** Now a backstop: every create runs the
> Pre-create check and goes out with `matchType=None`, which turns EH's merge
> off (ADR-0010), so this should no longer fire. By default, Employment Hero's
> unstructured-employee endpoint
> matches/merges by **Tax File Number**, not by the `externalId` this sync sends
> — so if two people ever share a TFN (a data-entry mistake, a placeholder value
> nobody replaced), the second person's sync silently lands on and overwrites
> the first person's EH record, and EH even relabels that record's `externalId`
> to the second person's id. Nothing about the write itself looks wrong to the
> sync — it only shows up because we separately track which Connecteam user
> already owns each EH employee id (`employee_map`). No employee action is
> possible; a payroll admin must check both people's records in EH directly.
> This never shows up in `/status` as `waiting_on_admin` — it surfaces as
> `broken`, the same bucket as a dead-lettered job.

### "I changed their name and payroll didn't update"
EH uses the **Legal** First Name / Legal Surname. Changing the profile name
doesn't change payroll. The profile *First name* is the employee's preferred
name and is not synced (`docs/field-mapping.md`). Edit the **Legal First Name**
or **Legal Surname** custom field instead; that edit syncs like any other.

### Re-syncing an employee
A resync is triggered by a **profile edit** in Connecteam (the `user_updated`
webhook, step 6) or by an onboarding pack reaching `completed` for the **first**
time (the sweep). It is **not** reliably triggered by un-approving and
re-approving a pack — the assignment does not dependably leave `status:
completed`, and the sweep only enqueues on the transition *into* `completed`. So
when a Correction message says "we'll sync again automatically", that depends on
the employee **editing their profile** — which is why step 6's webhook is
mandatory, not optional. To force a resync for an employee whose profile hasn't
changed, edit any field on their Connecteam profile (an identical re-save is
deduplicated and does nothing).

> **A new hire's edits before their pack is Approved never sync (by design).** The
> `user_updated` webhook fires on every field save, including mid-onboarding -
> before an employee has even submitted their pack for review. The sync
> silently ignores every one of these (no EH write, no message) until
> `onboarding_state` shows the pack reached `completed` at least once (see
> ADR-0002). Without this, someone filling out a dozen-plus fields one at a
> time would trigger a fresh Correction or Manual-follow-up on nearly every
> field, and every partial edit would land in EH before the record was ever
> meant to exist there.
>
> **People already in EH don't wait for approval** (ADR-0018). A **Linked
> employee**'s edit sends only what changed. An edit by someone on the Link
> list whose link was blocked tries it again. Their bank account is held until
> the name, BSB and account number are all filled in, then sent whole. So is
> their address, until the street, suburb, state and postcode are.

### "May no longer hold a full residential address"
Employment Hero blanks a **Linked employee**'s address when it's sent a suburb
it doesn't recognise. The sync puts the old address back within seconds and asks
the employee to fix theirs. This alert means it may not have: Employment Hero
went down, the job was cut off, or Employment Hero wouldn't take the old address
back either. The sync never stores the old address, so it can't be recovered
from D1 or the logs. After a dead-lettered job the address may be fine, as
Employment Hero isn't asked first. Open the person in Employment
Hero, and if the address is blank or incomplete, enter it by hand (ask them, or
use a recent pay document).

### Replaying a dead-lettered job
A message on `eh-payroll-sync-dlq` has already raised a System alert. Before it got
there, the sync tried it 6 times over about 15.5 minutes (retries after 30 s,
1 min, 2 min, 4 min, 8 min; ADR-0007). So the cause outlasted a short blip:
check Employment Hero and Connecteam status, and the Worker logs for
`message_send_failed` or the retry reason. After fixing the cause, re-drive it
with `wrangler queues`, or re-trigger the source edit in Connecteam (edit the
profile; first-time pack approval). Nothing auto-retries a dead-lettered job.

### After an award review or a newly installed award

EH updates award classifications after a Fair Work review, and installing a
second award adds new ones. Copy them into the Connecteam dropdown:

```bash
npm run provision-classification-field -- --dry-run   # see what would be added
npm run provision-classification-field
```

It only adds classifications the dropdown is missing; it never creates a
second field and never changes an employee's existing pick. A renamed
classification arrives as a new option, so admins should move affected
employees to it.

### Rotating keys
`npx wrangler secret put CT_API_KEY --config wrangler.deploy.json` (likewise
`EH_API_KEY` / `CT_WEBHOOK_SECRET` / `STATUS_TOKEN`) with the new value, then
rotate the far side. Run `npm run deploy:config` first if `wrangler.deploy.json`
isn't there. A key kept locally for testing also lives in `.dev.vars`. `CT_WEBHOOK_SECRET`
must be updated on the Connecteam webhook registration at the same time.
For `EH_WEBHOOK_SECRET` (leave balances), change it in `.dev.vars`, put it, then
run `npm run leave:webhook`, which updates EH.

`BASELINE_KEY` has no far side: the sync made it, and it keys the Baselines of
Linked employees (ADR-0009). Don't rotate it unless it has leaked. Keep it
backed up with `.dev.vars`. If it changes, whether rotated or lost, nobody in
EH is overwritten. Each Linked employee is re-baselined against their current
Connecteam profile on their next sync, with nothing sent, and the admin channel
gets one line about it. The cost: a Connecteam edit that hadn't synced before
the change is absorbed into the new Baseline and never sent. Re-saving the
same value won't send it either, since it now matches the Baseline. Ask anyone
who edited their profile around then to check EH: fix it there by hand, or
have the employee change the value and change it back. A pending link whose
Baseline was taken under the old key takes a new one at its link instead
(ADR-0014), so its edits since confirmation aren't sent: re-run the link
stage to take them again.

To rotate on purpose, first check nothing is waiting: `ops.queueBacklog` on
`/health` is `0`. Then make a new key, replace the `BASELINE_KEY` line in
`.dev.vars` with it, and put it (`update.sh` never replaces a key the Worker
already has):

```bash
npm run deploy:config
key=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')
grep -v '^BASELINE_KEY=' .dev.vars > .dev.vars.new && echo "BASELINE_KEY=$key" >> .dev.vars.new && mv .dev.vars.new .dev.vars
printf %s "$key" | npx wrangler secret put BASELINE_KEY --config wrangler.deploy.json
```

Back up `.dev.vars` afterwards.

---

### Switching the Payroll ID source to the CT User ID

For a live deployment whose field map reads the Payroll ID from a Connecteam
field (`identity.externalIdFrom: { "customFieldId": … }`, ADR-0011), when
EH's External IDs are really the Connecteam User IDs. The usual cause is a
field holding each person's **EH Employee ID**, which EH shows right beside
the External ID (#219). The symptom: repeated **Can't-link alerts** ("a
different EH External ID") and `/health` `ops.pendingLinks` that never drops.

**Not before this release** (#225–#229). An earlier build takes each pair's
Baseline at the link, so edits made while someone was blocked would be lost,
and a blocked person already approved isn't retried until their next profile
edit. Until then the alerts are known and harmless; tell the client so.

**On one call:** the client's **technical person** runs the commands, their
**payroll admin** makes the Keep EH's / Use Connecteam's choices in step 5,
and the **integrator** pauses and resumes the queue and reads `/health`. Allow
about 30 minutes, plus a few seconds per waiting pair in step 5.

**Before the call**, the payroll admin checks each **Linked employee** whose
Connecteam address starts with a unit or level ("Unit 3, 100 Sample Street,
…"), or takes another form #234's upgrade note lists. This release sends
their full street line, so at their next edit their whole residential address
goes from Connecteam once, overwriting EH's. Where EH holds a different, newer
address, update Connecteam to match first (#234's step 4). The rest of #234's
upgrade note is folded into the steps below.

0. **Take the counts** (read-only, counts only, no names or ids):

   ```sh
   npm run deploy:config
   npx wrangler d1 execute eh-payroll-sync --remote --config wrangler.deploy.json --command "SELECT
     (SELECT COUNT(*) FROM pending_link) AS waiting,
     (SELECT COUNT(*) FROM pending_link WHERE eh_employee_id IS NULL AND NOT EXISTS (SELECT 1 FROM onboarding_state o WHERE o.ct_user_id = pending_link.ct_user_id AND o.status = 'completed')) AS new_hires_not_approved,
     (SELECT COUNT(*) FROM employee_map WHERE linked_at IS NOT NULL) AS linked,
     (SELECT COUNT(*) FROM employee_map WHERE external_id IS NOT NULL AND external_id <> CAST(ct_user_id AS TEXT)) AS other_external_id"
   ```

   `waiting` is the Link list (the same number as `ops.pendingLinks`, except
   that `/health` leaves out anyone found archived in Connecteam, so it can be
   lower here and in step 8), and
   `new_hires_not_approved` (people marked "New hire, not this person" who
   still wait for approval) is what it should drop to in step 8. Confirmed
   pairs don't wait for approval (ADR-0018). People counted in
   `other_external_id` already synced or linked under a copied value. They keep
   working, since a stored Payroll ID wins (ADR-0011), so leave them alone. If
   any turn up, raise a follow-up issue.

   Then check whether any waiting pair already has a stored Baseline:

   ```sh
   npx wrangler d1 execute eh-payroll-sync --remote --config wrangler.deploy.json --command "SELECT COUNT(*) AS with_baseline FROM pending_link WHERE baseline IS NOT NULL"
   ```

   `no such column: baseline` means the deployment is from before this
   release, so none has: carry on. A count above `0` means it's already on
   #225–#229. Then do #234's upgrade note, steps 1–3, before step 1 here, so
   those pairs' stored Baselines are taken again with the new street line.
1. **Update:** `./scripts/update.sh`, with the field map unchanged. It deploys
   this release and its migrations. People stay blocked, and nothing is lost,
   because they have no Baseline yet. Updating before the link stage is safe
   here, though #234's upgrade note runs its link-stage check first. That
   order protects a stored Baseline, and step 0 found none. Once the update is
   live, no confirmed pair links until you start linking in step 5, and step 5
   takes their Baselines with the new street line. A pair the old Worker links
   during the update (approved, and EH held no External ID) takes its Baseline
   at the link, so nothing is sent for it.
2. **Switch the field map locally** (nothing live changes yet). First copy
   `clients/self/field-map.json` and `clients/self/field-picks.json` aside,
   to back out with.
   1. `npm run field-check`, then type the **EH External ID** row's number.
      Answer `y` to "Does another system … already set the EH External ID",
      and pick the field in use now. The data check should say it holds EH
      Employee IDs and refuse it. Answer `y` to "Use it only to suggest links
      in the link stage?", so it becomes the **EH Employee ID hint**.
      **Stop here** if the check says the field mostly holds EH External IDs:
      it's the right field, and this procedure isn't the fix.
   2. `npm run discover -- --client self` writes both into the kept
      `clients/self/field-map.json`: `externalIdFrom: "userId"` and
      `ehEmployeeIdHint`. Then `npm run validate-field-map`.
3. **Go / no-go:** `npm run preflight` (read-only), which reads the local
   field map. Every waiting person should be **On the Link list: links, no
   EH write**: that proves EH already holds their Connecteam User ID. **links,
   writes External ID** is fine too (EH had none, so the sync writes it). A
   **Link will be blocked** row is dealt with in step 5.
4. **Pause the queue** (see "Emergency stop"):
   `npx wrangler queues pause-delivery eh-payroll-sync-queue`.
5. **Re-run the link stage for every waiting pair:** `npm run link`, with the
   payroll admin. **To review** lists only the pairs with something to decide:
   a detail changed while they were blocked (Keep EH's / Use Connecteam's), or
   an EH External ID that isn't their Connecteam User ID (Link and replace, or
   pick a different EH employee). The hint suggests the EH employee where it
   can. This is #234's link-stage check too: a Residential address still
   listed for someone whose address starts with a unit or level really
   differs, so pick Keep EH's if EH's is right. Save even when nothing needed
   a choice. It takes a Baseline for each
   pair that has none yet (shown as **re-confirmed**), and lets the sweep
   try every pair again (#229). A pair confirmed before this release has no
   Baseline, and falls back to the old behaviour unless it's saved here.

   It then names up to 5 people and asks **Start the trial now?** (with 5
   pairs or fewer, **Start linking now?**, which links them all). Answer no,
   run the `npm run eh-diff -- snapshot …` command it prints, then run the
   link stage again, save, and answer yes. Nobody links yet: the queue is
   paused.
6. **Save the new field map for the sync:** `npm run save-settings`. It lists what
   differs from the saved one, which should be step 2's changes only. If none was
   ever saved, it only says it saved it.
7. **Resume:** `npx wrangler queues resume-delivery eh-payroll-sync-queue`.
   The 1-minute sweep queues the trial pairs, approved or not, and they link
   within minutes: `ops.pendingLinks` drops by up to 5. Wait for the "linking
   trial has finished" message, then run `npm run eh-diff -- diff`. It may
   show only `externalId`, and what each Link notice says was sent.
8. **Release the rest:** `npm run link`, save, and answer yes to **Release the
   rest?** (With 5 pairs or fewer, step 5 already did.) Check that `/health`
   `ops.pendingLinks` drops to step 0's `new_hires_not_approved`,
   `ops.queueBacklog` drains to `0`, and the Can't-link alerts stop. Delete
   `eh-snapshot.json`: it holds full EH records.

**Why the pause matters:** everything queued during steps 5 and 6 must be
handled by the Worker that uses the Connecteam User ID. Without the pause,
starting the trial in step 5 lets the Worker with the old field map try the
trial pairs and block them again.

**To back out** before step 6: resume the queue and put `field-map.json` and
`field-picks.json` back. Nothing live used them. After step 6, put them back and
run `npm run save-settings` again. Pairs keep the Baselines step 5 took, and anyone already
linked stays linked under their Connecteam User ID.

**Don't run `npm run save-settings` before step 6.** It would put the new map live
before the link stage has taken everyone's Baseline.

## Leave balances

Optional, and off unless `LEAVE_SYNC` says otherwise (ADR-0017). Copies each
linked person's leave balances from EH into Connecteam: soon after leave changes
in EH (usually within a minute, or up to a few minutes while the hourly run is
going), and once an hour for everyone. It never changes anything
in EH, and onboarding carries on the same with it on, off or broken.

The balance Connecteam shows is EH's balance, less leave that's approved but not
yet in a finalised pay run, and never below 0. EH says 40 h and 7.6 h is approved
for next month: Connecteam shows 32.4 h.

Leave that payroll types straight into a pay run, with no approved leave record,
only comes off when that pay run is finalised.

| `LEAVE_SYNC` in `.dev.vars` | What it does |
|---|---|
| blank or `off` | Nothing |
| `preview` | Works everything out every hour, and writes nothing to Connecteam |
| `on` | Sets the balances |

The deployed sync only changes mode when you deploy.

### Before you start

- Connecteam **Expert** plan or higher on all three hubs.
- Ask the client: which leave types should show, and are they all in **hours** in
  EH? Does anyone rely on the balances in Connecteam today? The first `on`
  overwrites them for the mapped types.
- **Leave is still requested in EH.** The client tells staff this before go-live.
  Managers decline requests made in Connecteam, and point the person to EH.

On **every** Connecteam policy to be synced (Time off → Policies):

- it counts hours, has a limit, and gives **0 hours** per cycle, so only the sync
  changes it
- "Limit negative balance" is on, at **0 hours**
- visibility is **Fully visible**
- "Time off request requires admins approval" is **on**. Off, requests approve
  themselves, and the balance drops with nothing in EH

### Set up, in preview

1. **Map the leave types.** Run the check. It changes nothing, and lists both
   systems' leave types with their IDs:

   ```bash
   npm run leave:check
   ```

   Fill in `clients/self/leave-types.json`: one pair for each leave type, with the
   IDs and names from that list. `confirmedPolicyIds` holds every policy of that
   type, once you've checked its settings above. Run the check again until it
   passes. Then back the file up with `field-map.json` and `.dev.vars`: git
   ignores it. If you change it after step 4, run `npm run save-settings`: the
   sync runs on the copy saved in its database (ADR-0019).

2. **Make the webhook's secret and choose preview.** Run this once. Afterwards,
   edit the `LEAVE_SYNC` line instead of adding another:

   ```bash
   printf '\nLEAVE_SYNC=preview\nEH_WEBHOOK_SECRET=%s\n' "$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')" >> .dev.vars
   ```

3. **Store the secret in Cloudflare.** The deploy refuses without it:

   ```bash
   npm run deploy:config
   grep '^EH_WEBHOOK_SECRET=' .dev.vars | cut -d= -f2- | tr -d '\n' | npx wrangler secret put EH_WEBHOOK_SECRET --config wrangler.deploy.json
   ```

4. **Deploy.** `update.sh` also makes the two leave queues. A plain
   `npm run deploy` doesn't, and fails if they aren't there:

   ```bash
   ./scripts/update.sh
   ```

5. **Register EH's webhook.** It first sends the sync a signed test, so a wrong
   secret shows now. It's safe to run again:

   ```bash
   npm run leave:webhook
   ```

### Check the figures

```bash
npm run leave:preview
```

It lists each person's EH balance, what Connecteam shows now, and what it would
become. It takes a second or so for each person. **It prints names and hours, so
don't paste it into an issue or a chat.** The client checks the figures against EH.
It also lists:

- time off approved in Connecteam that EH doesn't have: enter it in EH, or
  decline it in Connecteam
- approved EH leave that ended over 60 days ago and never went into a pay run. It
  lowers the balance until payroll applies it or removes it. Several of these
  can mean payroll types leave straight into pay runs. Stop and tell the integrator

**The pay run check. Don't turn leave on until it passes.** Around one of the
client's normal pay runs with leave in it, run the preview just before they
finalise it, and again just after. For a person whose leave is in that pay run:

- **EH balance** drops by those hours
- **Would be** stays the same, except for new leave the pay run added

If EH's balance doesn't drop, leave `LEAVE_SYNC=preview` and tell the integrator:
the sums would be wrong.

> Never finalise a pay run in the test EH business. Its Single Touch Payroll is
> on, so it could lodge with the ATO.

### Turn it on

Change the line in `.dev.vars` to `LEAVE_SYNC=on`, then run `npm run deploy`.
Balances are set at the next hourly run. Run `npm run leave:preview` after it:
no row should say "changes".

### What to watch

`/health` has a `leave` block while it's in preview or on. If the block is missing,
leave is off, or its tables can't be read. It never makes `ok`
false, so the health watch doesn't report leave problems.

| Field | Meaning | Watch for |
|---|---|---|
| `leave.mode` | `preview` or `on` | not what `.dev.vars` says = it wasn't deployed |
| `leave.leaveTypes` | whether the mapping can be used | anything other than `ok`: fix the file, pass `npm run leave:check`, then `npm run save-settings` |
| `leave.lastHourlyRunAt` | when everyone was last queued | more than about an hour old |
| `leave.lastRefreshAt` | the last refresh that worked, for anyone | well behind `lastHourlyRunAt` |
| `leave.pausedAt` | when it last stopped for the day, to leave Connecteam's daily calls for onboarding | a time from today, day after day |
| `leave.deadLettered` | leave jobs that failed every retry, since the start | a number that grows |
| `leave.people` | how each person's last refresh went | `failed`, or `not_in_eh` |

`people` counts: `ok`; `partly_skipped` (a leave type was left alone, and the
preview says why); `left` (past their last day: set to 0 once, when on); `not_in_eh` (EH has no
employee with the stored ID); `failed`.

The alerts channel gets two messages about leave:

| Message | What to do |
|---|---|
| Time off was approved in Connecteam, but Employment Hero doesn't have it | Enter it in EH, or decline it in Connecteam. Sent once for each request |
| Leave balances aren't updating, because the saved list of leave types can't be used | Pass `npm run leave:check`, then run `npm run save-settings`. Sent once a day at most |
| Leave balances aren't updating (every retry failed) | Check that both systems are up, and that both API keys still work. A wrong key stops onboarding too. Sent once a day at most. It tries again every hour |

If you add a leave type to the mapping later, people who had already left and
been set to 0 aren't looked at again. Set the new type to 0 for them by hand.

### Stopping them in a hurry

```bash
npx wrangler queues pause-delivery eh-payroll-sync-leave-queue
```

Balances stay as they are, and go out of date. `npx wrangler queues resume-delivery eh-payroll-sync-leave-queue`
starts them again. Nothing is lost: the next hourly run covers everyone.

### Turn it off

1. Change the line in `.dev.vars` to `LEAVE_SYNC=off`, then run `npm run deploy`.
   That stops everything.
2. **Connecteam keeps showing the last balances, and they go out of date.** Set
   each policy's visibility to "Policy visible, balances hidden".
3. If it isn't coming back, take out the EH webhook, then the queues:

   ```bash
   npm run leave:webhook -- --remove
   npx wrangler queues consumer remove eh-payroll-sync-leave-queue eh-payroll-sync
   npx wrangler queues consumer remove eh-payroll-sync-leave-dlq eh-payroll-sync
   npx wrangler queues delete eh-payroll-sync-leave-queue
   npx wrangler queues delete eh-payroll-sync-leave-dlq
   ```

   Cloudflare may say a consumer isn't there. That's fine: go on. To turn leave on
   again later, `update.sh` makes the queues and `npm run leave:webhook` puts the
   webhook back.

---

## Updating the deployment

```bash
./scripts/update.sh
```

`git pull` → `npm ci` → `npm test` → `deploy:config --check-live`, which also
checks the field map (see §5,
"Where the deployment's values live") → `wrangler d1 migrations apply --remote`
→ `save-settings --if-missing` → `wrangler deploy` → `/health` check. The
`save-settings` step saves the field map and other settings in the sync's database
if they were never saved. If this computer's differ from the saved ones, it says
what differs, changes nothing, and the sync carries on with the saved ones. If the deploy prints no `workers.dev`
address (a copy on its own domain may not), it says so: open `/health` on the
sync's own address yourself. If the `/health` check fails, the script stops
without "update complete", but the new version is already deployed: it says so,
with the version.

A deployment from before linking has no `BASELINE_KEY` on the live Worker.
The check then puts one: the one in `.dev.vars` if it's there, otherwise a new
one it adds to `.dev.vars` first. Back up `.dev.vars` afterwards. It never
replaces a key the Worker already has, since a new key re-baselines every
Linked employee ("Rotating keys"). Fails loudly on any step; the check
stops it before anything on Cloudflare changes. Run by the client's
IT, or by the integrator on a support call. A non-technical owner should not run
this unaided.

### Upgrade notes

What to do for a given release, beyond the update itself: usually after
`update.sh`, but a note that says "before" comes first.

- **#311 (nobody is new until the admin says so):** the update alone changes
  nothing, and new hires still sync on approval. The next time you answer or save
  in the link stage, it asks once about everyone not yet synced whom it can't
  find in EH, and holds them on approval until they're answered. So go through
  the whole list in that run. Anyone who joins Connecteam later isn't asked
  about unless EH has a possible match. Update before running the stage: it
  needs the new database table.
- **#305 (the sync runs on settings saved in its own database):** nothing the sync
  sends changes. The update that brings this in still runs the old script, so it
  doesn't save them yet, and the sync keeps using the map built into it. Save them
  once after the update, or leave it to the next one:

  ```bash
  npm run save-settings
  ```

  **From then on, changing the field map or the leave types means editing the file,
  then `npm run save-settings`.** A deploy alone no longer does it (§4, "Save it
  for the sync").

- **#264 (people left undecided in the link stage are held, not created):** the
  update alone changes nothing. It starts with the next link stage save, which
  records who was left undecided. So if an earlier run left people undecided
  and their packs aren't approved yet, run the link stage once more after the
  update (`./scripts/setup-wizard.sh --stage link`) and save. Until then, keep
  holding approval for them. Update before running it: it needs the new
  database table.
- **#273 (copies whose deploy prints no `workers.dev` address):** the update
  that brings this in still runs the old script, so it stops once more right
  after the deploy, without its "update complete" line. If wrangler's output
  shows the deploy went through, the new code is live: check `/health` by hand.
  Later updates finish normally.
- **#258 (confirmed pairs link without approval, trial first; ADR-0018):**
  tell the client's admin before updating.
  - **Waiting confirmed pairs stop linking at approval.** After the update
    none of them links, even if their pack is already approved, until you run
    the link stage (`./scripts/setup-wizard.sh --stage link`), save, and start
    the trial. Then release the rest: "Rolling out linking on a live
    deployment", step 3. The weekly digest counts them until you do.
  - **Linked employees' edits start syncing without approval**, as soon as
    the update is live. Each sends only what changed since their Baseline,
    which includes edits made earlier that were waiting for approval. For
    anyone linked whose pack isn't approved, check with the payroll admin that
    Connecteam is right first.
  - **New hires don't change.** Keep holding approval for anyone who may
    already be in EH and isn't on the Link list yet.
  - Update before running the link stage: until then it stops, saying the
    database is from before this version.
  - `update.sh` changes the database a minute or so before it deploys. In that
    gap the old Worker still links on approval, so don't approve anyone during
    the update.

- **#266 (super filled in after the link):** a Linked employee whose super was
  blank at the link, and who filled it in later, never had it sent to EH, and
  nobody was told. The update fixes it from then on. After `update.sh`, find
  anyone already missed:

  ```bash
  npm run super-check
  ```

  It's read-only and prints Connecteam and EH ids only. It exits `0` with nobody
  to look at, `2` with someone listed, and `1` if the check itself failed.
  - **No super fund in EH:** almost certainly missed. Enter their super in EH by
    hand from their Connecteam profile. Saving the same super again in
    Connecteam doesn't send it.
  - **EH holds a different super fund, or Connecteam has a self-managed one:**
    may be missed, or EH may have been kept up to date by hand. Check with
    payroll which is right. A self-managed fund is always listed when EH holds
    any fund, since the sync can't compare it.
  - **Couldn't be checked:** archived in Connecteam, or EH didn't answer. Run it
    again, then check whoever is left by hand.

  Nothing to do for waiting pairs. For anyone linked or confirmed before this
  release whose Baseline has no super in it yet, their next sync settles it. (It
  doesn't help anyone already missed: their super is in the Baseline, so only
  `super-check` finds them.)
  - **Still blank in Connecteam:** nothing happens, and super filled in later is
    sent like any other change, even if EH holds a fund.
  - **Already filled in, and EH holds no fund:** it's sent.
  - **Already filled in, and EH holds that same fund:** nothing happens.
  - **Already filled in, and EH holds a different fund:** it isn't sent, and the
    alerts channel gets one "super in Connecteam was not sent" notice to compare the
    two by hand.
  - **A self-managed fund in Connecteam:** never sent. The alerts channel gets
    one notice to add it by hand if they switched from a fund with a USI, or EH
    holds no fund. Otherwise nothing is said, as it may already be set up;
    `super-check` lists them.
- **Leave balances (ADR-0017):** nothing to do. They're off until you set them up
  ("Leave balances"). The update adds two empty tables, and `npm install` puts a
  placeholder at `clients/self/leave-types.json`. Leave it there: a deploy fails
  if that file is missing or isn't valid JSON, even with leave off. It says so before
  anything on Cloudflare changes.
- **#225–#229 (Link list Baselines, Link and replace External ID, the
  Can't-link alert, the EH External ID setup check, a saved pair retried by
  the sweep):** re-run the link stage
  (`npm run link`) and save, for **every** waiting pair, so each takes its
  Baseline. A pair confirmed before this release falls back to the old
  behaviour until it's saved again. A deployment whose Payroll ID comes from
  a field holding EH Employee IDs follows "Switching the Payroll ID source to
  the CT User ID" instead.
- **#234 (the street line keeps a unit or level):** do this one **before**
  `update.sh`, in the order below. A deployment switching its Payroll ID
  source on the same call follows "Switching the Payroll ID source to the CT
  User ID" instead, which fits these steps in. An address that starts with a unit or
  level, then the street ("Unit 3, 100 Sample Street, …", "Level 2, Sample
  Tower, 100 Sample Street, …"), was sent as that first part only ("Unit
  3"). It now maps to the full street line. A few rarer forms change too
  (listed at the end). For each person whose street line changes, the new
  value differs from their Baseline, so their whole residential address
  (street, suburb, state and postcode) is sent from Connecteam once,
  **overwriting EH's**:
  - A **Linked employee**: at their next sync, which waits for their next
    edit in Connecteam. It's an ordinary edit, so no Success message.
  - A **waiting pair** (confirmed, not yet linked) with a stored Baseline: at
    the link, which comes once linking is started or released (#258). On a
    release before #258 it can come as soon as the new code is live (the sweep
    checks for approvals every minute). The Link notice names it as sent
    from Connecteam. That happens **even if you chose Keep EH's** for it at
    confirmation, because the cut street line was what you kept, and
    re-running the link stage keeps the stored Baseline. A pair confirmed
    before #225 and never saved has no stored Baseline: it takes one at the
    link, and nothing is sent for it.

  The link stage on your machine has to have the new mapping, and its
  database has to be migrated, before it can show the right answer, while
  the live Worker is still on the old code. So:

  1. `git pull && npm ci`, then `npm run deploy:config` to rebuild
     `wrangler.deploy.json`.
  2. Apply any new migrations:
     `npx wrangler d1 migrations apply eh-payroll-sync --remote --config wrangler.deploy.json`.
     #234 adds none. The one a deployment from before #226 is missing
     (`0010`) only adds a column, which the live Worker ignores. Without it
     the link stage stops with `no such column: external_id_to_replace`.
  3. `npm run link`. Open each waiting pair whose Connecteam address starts
     with a unit or level (or matches a form at the end) in the Edit pop-up:
     - Residential address **isn't listed**: Connecteam's address now
       matches EH's, so the send changes nothing in EH.
     - It **is listed**: something in the address still differs. Pick Keep
       EH's there if EH's is right. That takes the Baseline again, so other
       changes since confirmation are decided in the pop-up too.
  4. For each **Linked employee** whose street line changes: if EH holds a
     different, newer address (fixed by hand in EH, say), update Connecteam
     to match, or their next edit puts Connecteam's back.
  5. `./scripts/update.sh`. Its migrations step finds nothing left to apply.

  Every other address maps to the same street line as before, so nothing is
  sent for it. The rarer forms that change, each sent the same way:
  - An address with a leading comma (", 100 Sample Street, …") now maps to
    "100 Sample Street" instead of a blank street line.
  - Rarely, a first part that holds a number but is a street the mapping
    doesn't recognise (a shop on a mall or quay, "Highway 1") has later
    parts joined on, up to one that is numbered or ends in a street type:
    "Shop 12 Sample Mall, Sample Arcade, …" maps to "Shop 12 Sample Mall,
    Sample Arcade".
  - A postal box first ("PO Box 12, 100 Sample Street, …") now maps to
    "PO Box 12, 100 Sample Street".

  #247 changes the postal box again, to the street alone ("100 Sample
  Street"; see its note). The shop on a mall keeps #234's value.
- **#247 (more street-address forms):** do this one **before** `update.sh`,
  with the same steps as #234's note (1 to 5), and on the same call if both
  are new to this deployment. It changes the street line only where the
  first part is plainly a unit or level (a unit word and its number, like
  "Unit 3", "Unit 3/4", "Shop 1-3" or "Lot 7"; a bare number; or a floor),
  a postal box, or a building, in these forms. Each person whose street line changes has
  their residential address sent from Connecteam once, as #234's note
  describes:
  - A unit or level first, then the street, where #234 still sent only the
    first part: the locality written with no state ("Sampleville 3000"),
    split over parts ("Sampleville, VIC, 3000"), dotted ("Vic.", "N.S.W."),
    postcode first ("Sampleville 3000 VIC") or with "Australia" and no
    comma; or a street #234 didn't read: a type its list left out (Mall,
    Quay, Plaza, Broadway, Glen, Heights and others), or a numbered route
    ("Highway 1"). Now the full street line.
  - A unit, then a building or estate name ("Sample Court", "2 Sample
    Estate"), then a certain street (a street type with a number, a corner,
    or a numbered route): "Unit 3, Sample Court, 100 Sample Street, …" was
    "Unit 3, Sample Court", now all three.
  - A building first, then a certain street ("Sample Shopping Centre, 100
    Sample Street, …"): was the building alone, now both.
  - A postal box first, then a street #234 reads or a certain street ("PO
    Box 12, 100 Sample Street, …"): was "PO Box 12, 100 Sample Street"
    under #234, now "100 Sample Street".

  Any other first part maps exactly as #234 maps it, so nothing is sent
  for it: "Lot 5 Sample Cr, …", "Shop 12 Sample Mall, …", "Highway 1, …",
  "Unit 4 Sample Heights, …", "Sample Court (Unit 3), …", "#12 Sample
  Gardens, …". Each might be the street itself, or a unit in a named
  complex, and the text can't tell which. So #234's rare join of a later
  part onto a first part that is the street ("Shop 12 Sample Mall, Sample
  Arcade, …" maps to "Shop 12 Sample Mall, Sample Arcade") stays as it is
  (#256).

  In step 3, open each waiting pair whose Connecteam address takes one of
  these forms. Every other address maps as #234 does.

### If `update.sh` stops at `git pull` (clones from before the field map left git)

Clones made before the field map became git-ignored still have
`clients/self/field-map.json` tracked. The update that untracks it stops at
`git pull`, changing nothing, if the client edited or committed the map. To get
past it once:

```bash
cp clients/self/field-map.json ~/field-map.backup.json
git fetch origin
git reset --hard origin/main   # drops local commits and edits to tracked files; .dev.vars is untouched
cp ~/field-map.backup.json clients/self/field-map.json
./scripts/update.sh
```

Before the `reset`, check `git status` and `git log origin/main..` show
nothing but the field map. Anything else is a local change to the code; send
it to the integrator first. After this, `git pull` never touches the map again.

---

## Making a release

For the integrator. Clients don't install from releases yet: until the control
panel is ready (#260), they update with `update.sh`, and nothing here affects them.
The reasons are in ADR-0020.

### Once, before the first release: make the two keys

Each key is a file you choose the place for, outside this repo, locked with a
passphrase. Keep them apart: the one in use on your computer, and the spare
somewhere else, such as a USB stick in a safe.

```bash
npm run release:key -- in-use ~/release-in-use.key
npm run release:key -- spare /Volumes/spare-key/release-spare.key
```

Keep both passphrases in a password manager, each away from its key file. Commit
`src/release/trusted-keys.json`, which holds only the public halves, and merge it.

### Each release

1. Copy `release-notes/TEMPLATE.md` to `release-notes/<number>.md`, one higher
   than the last. Fill in "Urgent:" and "What you'll notice:", and merge it.
2. On your own computer, with `main` merged and CI green:

   ```bash
   git checkout main && git pull && npm ci
   npm run release:prepare
   npm run release:sign -- ~/release-in-use.key
   ```

   `release:sign` builds the release again and compares it, says what it's about
   to sign, then asks for the passphrase. Read what it says first: typing the
   passphrase is what approves it. Press Ctrl+C to stop.
3. Put everything in `release/` in a GitHub release tagged `release-<number>`, on
   the commit that `release:sign` named. The tag matters: it's how the next
   release's number and database changes are checked.

### If a release key is lost or copied

The other key still works, so clients can still update. Do this the same day if a
key was copied: whoever has it can sign a release that clients' pages accept.

1. Make a new key in place of the lost or copied one, under a new file name. Use
   `in-use` or `spare`, whichever it was:

   ```bash
   npm run release:key -- in-use ~/release-in-use-2.key
   ```

2. Commit `trusted-keys.json`. Make a release as above, marked urgent if the key
   was copied, and **sign it with the key you still have**.
3. Ask each client to install it. Until they do, their page still trusts the old
   key and doesn't know the new one.
4. **Keep signing with the key you still have until every client has installed
   that release.** Their page refuses anything signed with the new one before then.
   `release:sign` only knows what the newest release trusts, not who has installed it.

If a key was copied, also check that every release on GitHub is one you made, and
ask each client which release number they run. If one runs a release you didn't
make, treat it as a breach: use "Emergency stop" and change their keys
("Rotating keys").

If both keys are lost, no installed page will accept another release. Make two
new ones, then replace each client's page by hand. If both were copied, do that
straight away.

---

## Rolling out linking on a live deployment

For a client already running the sync whose **Pre-existing employees** aren't
linked yet (ADR-0009, ADR-0010, ADR-0018). A first setup doesn't need
this: the wizard's link stage already runs before the deploy (ADR-0012).

> **Rehearse first.** No client runs the link stage until every scenario in
> [`linking-rehearsal.md`](linking-rehearsal.md) has passed on the rehearsal
> deployment.

The integrator runs these steps. The admin doesn't need to hold approvals for
anyone confirmed on the Link list: approving one before their turn does
nothing to EH. But taking an approved person off the list again leaves them a
new hire, synced at their next profile edit, so link them to the right record
first. Nor for anyone left undecided in the link stage: approving them
makes them a **Held employee**, never a new EH record (#264). New hires are
approved as normal throughout.

1. **Update:** `./scripts/update.sh` puts the `BASELINE_KEY` linking needs
   (see "Updating the deployment"), applies the linking migrations and
   deploys. Back up `.dev.vars` afterwards: it now holds that key, and a lost
   key re-baselines every Linked employee ("Rotating keys"). From here the
   Pre-create check is live, so a mistaken approval becomes a **Held
   employee**, never an overwrite.
2. **Link stage:** `./scripts/setup-wizard.sh --stage link`. It runs the
   pre-go-live check first, then the Link list, with the admin on a
   screen-share. The header names the match in use, such as "Matching on:
   Connecteam User ID → EH External ID": check it's the one you expect before
   linking anyone. It reads the field map on this computer, not the one saved for
   the sync (`npm run save-settings -- --check` says if they differ),
   and anyone already synced or linked keeps the Payroll ID stored then. Employees who already synced aren't listed. Two rows have
   nobody to link:
   - **already matched by Payroll ID**: the EH employee already carries this
     person's Payroll ID. Nothing to link; nothing about them changes.
   - **Can't link: already linked to someone else**: the EH match is already
     linked to a different Connecteam user. Fix it by hand with the admin.
     Left as it is, they count as undecided, so they're held on approval.

   **Enter** or **`e`** on a linked pair opens its **Edit** pop-up: its EH
   External ID, and each detail that differs between Connecteam and EH, by
   name only, with **Keep EH's** (picked to start) / **Use Connecteam's**. A
   group (say Residential address) is one choice and goes whole. Enter on a
   row not yet linked links it, then opens Edit if the pair has details to
   choose. Esc goes back with the picks kept; nothing takes effect until **Save
   these links?**, which counts what the save does, links that will be blocked
   included.

   **Someone with no match** shows "not found in EH: new hire?" (#311). Ask the
   admin: Enter if they're new, or `/` to find them in EH. Until then they're
   held on approval. A **similar name** (a nickname, a typo, or a similar first
   name with the same mobile) is only a suggestion: press its number to link
   it, or the last number for a new hire.

   **Two people matched to the same EH employee** are named at the top. The list
   can't be saved until one is changed: `x` on the wrong one, or `/` to pick
   someone else.

   **Each answer is saved as it's given** (#311). To stop, press Ctrl-C and run
   the stage again later: the answers are still there. None takes effect, and
   everyone it asks about is held on approval, until you finish with `c`, `y`.

   When EH's **External ID** differs from the person's Connecteam User ID,
   the pop-up names both. If a check (email, TFN, or name + date of birth)
   agrees, it offers **Replace it with the Connecteam User ID**, confirmed
   with `y`. At the link, it's replaced only if EH still holds the value shown
   (ADR-0015). If no check agrees, it says which fail and how to fix them, and
   offers leave the link blocked / don't link / pick a different EH employee.

   On save, each confirmed pair's **Baseline** is taken with those picks
   (ADR-0014). Everything changed in Connecteam after this is sent at the
   link, with the Link notice naming it.

   **Re-running it** (`npm run link` runs the stage on its own): **To review**
   lists only the rows needing a decision, and the Status column says why:
   not linked yet, a saved link that would be blocked, an EH
   External ID that doesn't match, or details that differ with no choice
   made. Tab shows everyone. A stored Baseline is kept (a Replace choice
   alone keeps it too); picking a detail in a pair's Edit pop-up takes it again, so changes since it was confirmed are decided
   there instead of sent. A pair saved before Baselines existed gets one on
   save (Keep EH's unless picked), counted as **re-confirmed**. stderr shows
   how long each load step took.

   Before you save, the pop-up names everyone who **will be created as new** in
   EH, with their row number (↑↓ and PgUp / PgDn scroll a long list), and
   under them anyone marked "don't link", who is created too unless the check
   on approval finds them. Read it
   with the admin: if someone on it is already in EH, go back, press Tab to
   show everyone, and use `/` on their row to find and link them. Someone whose
   EH record shares nothing the sync can match is only caught here.

   Anyone **left undecided**, with or without a match, is held when their pack is approved,
   not created (#264). They stay under To review on the next run, where you
   link them or mark them "New hire, not this person".

   Confirm **everyone** in this one save. Saving links nobody by itself. Every
   save also lets the sweep try each pair on the list again, such as one whose
   link was blocked.
3. **Trial, then release** (ADR-0018). Both are questions the link stage asks
   after a save.
   1. **Snapshot.** The stage names up to 5 trial people and asks **Start the
      trial now?** Answer no, and run the command it prints
      (`npm run eh-diff -- snapshot <EH id>...`).
   2. **Start.** Run the link stage again, save, check it names the same people,
      and answer yes. They link within a few minutes, approved or not. (With 5
      pairs or fewer it asks **Start linking now?**, which links them all, and
      there's nothing to release.)
   3. **Check.** The alerts channel says when the linking trial has finished,
      with counts. Then `npm run eh-diff -- diff`. It must exit `0`, showing
      `externalId set` and nothing else, apart from details picked as
      Connecteam's in step 2 or changed in Connecteam since (each named in
      their Link notice). `GET /status` shows each linked person `ready` with
      `linked: true`. A pair that couldn't link has a Can't-link alert; it
      doesn't stop the release.
   4. **Release.** Run the link stage once more, save, and answer yes to
      **Release the rest?** The sweep queues 20 a minute (200 people ≈ 10
      minutes). After the first 3 Link notices, the rest are counted in one
      Bulk summary (ADR-0013). Pairs confirmed later link without another trial.
   5. Delete `eh-snapshot.json` when done: it holds full EH records.

### Payroll IDs from a Connecteam field

When another system already set each existing employee's EH External ID and
the client has copied them into a Connecteam text field (ADR-0011), the field
does the matching and no Link list is needed for those people:

1. Pick the field: `npm run field-check`, change the **EH External ID** row,
   answer `y` to "Does another system … already set the EH External ID", and
   pick it. The check compares its values with EH (counts only) and accepts it
   only when most are EH External IDs. One holding mostly EH Employee IDs is
   refused, and can be kept as the EH Employee ID hint instead (#228). Then
   `npm run discover -- --client self`. On a deployment with a tuned map,
   discover writes `clients/self/field-map.draft.json` beside it: copy its
   `identity` block into `clients/self/field-map.json`, then
   `npm run validate-field-map`.
2. `npm run preflight`, and fix what it flags in Connecteam: IDs not found in
   EH, an ID used twice, blanks for people already in EH, and rows where no
   other detail agrees.
3. `./scripts/update.sh` (it puts `BASELINE_KEY`, as in step 1 above; back up
   `.dev.vars`). Then `npm run save-settings`, so the sync uses the new field map.
4. Release a canary of 3–5 people whose rows came back found with every key
   agreeing (snapshot and diff as above; the diff should show no change at
   all, since EH already holds their Payroll ID), then everyone else. These
   people link when their pack is approved, so here the admin does hold
   approvals: the linking trial covers only the Link list.

A Payroll ID changed in Connecteam after the first sync or link raises one
alert ("The Payroll ID for … changed in Connecteam; the sync still uses the
old one"), and the sync keeps the stored key. To re-key
someone on purpose, change it in EH and in D1 `employee_map.external_id` by hand.

### What to watch

- **`/health`:** `ops.pendingLinks` drops by up to 5 in the trial. After the
  release it falls to the number of new hires on the list still waiting for
  approval, plus any blocked links. `ops.linked` rises by the number linked, `ops.held` stays `0` (unless someone left undecided is approved, #264) and `ops.queueBacklog` drains.
- **`GET /status`:** nobody `broken`, and nobody `waiting_on_admin` with
  "held on approval" except someone you left undecided.
- **Stop rule:** if any EH record changes beyond its Payroll ID (the diff
  exits `2`, or the admin spots it in EH), use the **Emergency stop** straight
  away, then work out why before resuming.

### Unlinking someone

When someone is linked to the wrong EH employee, or was created by mistake:

```bash
npm run person -- unlink <Connecteam user ID, or part of a name>
```

1. It names who they're linked to and asks before it changes anything. From a
   yes on, nothing syncs for them.
2. If it asks you to, clear the **External ID** on that EH employee in
   Employment Hero (General settings). It checks when you say it's done. It
   doesn't ask when the ID came from a Connecteam field: that one is yours, so
   leave it in EH, and correct the Connecteam field if it's wrong.
3. Re-run the link stage (`./scripts/setup-wizard.sh --stage link`). Link them
   to the right EH employee, or mark them "New hire, not this person". If step
   2 was missed, they can't be linked elsewhere or created, and an alert says so.

**To undo it,** link them to the same EH employee again. The link stage shows
which details differ by then, and you pick which to keep.

Until you decide, they're `waiting_on_admin` in `GET /status` and the weekly
digest. "Don't link this person" leaves them held too. Details already sent to
the wrong EH employee stay there: correct those by hand. So do their leave
balances in Connecteam, until they're linked again. Two things that can't be
put back: an External ID that the link replaced, and a message already sent.

### Leaving one person out

```bash
npm run person -- leave-out <Connecteam user ID, or part of a name>
npm run person -- include <the same>     # undoes it
npm run person                           # lists everyone left out, and everyone unlinked
```

They're never created, updated or messaged, and aren't counted as waiting.
Someone already in EH stays there as they are, and leave balances carry on.
Once included again, what they changed in Connecteam meanwhile is sent within a
few minutes. The list also shows people left out by a Connecteam answer, such as
their Employee Status: change that in Connecteam to include them.

### A change that hasn't reached payroll

A Linked employee's bank account or address is only sent once it's all filled
in. If it stays part-filled for a day, the alerts channel gets one message:
Employment Hero still has the old details. Ask the person to finish it, or
update it by hand before the pay run.

If the sync links someone while you have the link stage open, what you changed
for them there isn't saved. The stage names them when you save.

---

## Tearing down / starting over

> **Deleting the Worker alone is not a reset.** Deleting `eh-payroll-sync` (in the
> dashboard or with `wrangler delete`) leaves its D1 database and both queues
> behind. A wizard re-run then says "Database already exists - reusing it", and
> the old `employee_map`, onboarding state and audit log carry over into what
> was meant to be a clean deployment. Delete everything below.

> **Check the account first.** These commands delete by name, and every
> deployment uses the same names. Run `npx wrangler whoami` and confirm it's the
> account you mean to clear, not one running a live Sync.

Two paths. **Starting over** (re-running the wizard on the same Connecteam and
Employment Hero accounts) is steps 1–7. **Removing for good** adds step 8.

1. **Back up the database (optional).** It holds ids, outcomes and audit rows
   only, never employee values, but it's the only history of who synced when:

   ```bash
   npm run deploy:config && npx wrangler d1 export eh-payroll-sync --remote --output=eh-payroll-sync-backup.sql --config wrangler.deploy.json
   ```

2. **Delete the Connecteam webhook first**, so Connecteam stops posting to a
   URL that's about to disappear. Find its id (the one whose `url` is this
   Worker's `/webhook`), then delete it. This is the same call the wizard uses
   to remove duplicates:

   ```bash
   curl -sS -H "X-API-KEY: $CT_API_KEY" https://api.connecteam.com/settings/v1/webhooks
   curl -sS -X DELETE -H "X-API-KEY: $CT_API_KEY" \
     https://api.connecteam.com/settings/v1/webhooks/<id>
   ```

   On a restart to the same URL the wizard would update a leftover webhook
   rather than add a second one, but a new deployment with a different URL
   would leave the old one posting to nothing.

   If leave balances were ever set up, take EH's webhook out too:

   ```bash
   npm run leave:webhook -- --remove
   ```

3. **Disconnect the Worker from both queues.** Cloudflare refuses both
   deletes while the Worker is still attached (checked on a throwaway Worker
   and queues, 2026-10-04):
   - the Worker: "Cannot delete this Worker as it is a consumer for a Queue
     [code: 10064]"
   - the dead-letter queue: "Cannot delete queue 'eh-payroll-sync-dlq' that serves
     as dead letter queue for consumers [code: 11005]"

   So detach it first:

   ```bash
   npx wrangler queues consumer remove eh-payroll-sync-queue eh-payroll-sync
   npx wrangler queues consumer remove eh-payroll-sync-dlq eh-payroll-sync
   ```

   And, if leave balances were ever set up:

   ```bash
   npx wrangler queues consumer remove eh-payroll-sync-leave-queue eh-payroll-sync
   npx wrangler queues consumer remove eh-payroll-sync-leave-dlq eh-payroll-sync
   ```

   Until step 4, the cron can still add messages to the sync queue with
   nothing reading them. They go when the queue is deleted in step 5.

4. **Delete the Worker.** This also removes its secrets and its 1-minute cron.
   `--dry-run` first shows what it would do:

   ```bash
   npx wrangler delete eh-payroll-sync --dry-run
   npx wrangler delete eh-payroll-sync
   ```

5. **Delete both queues:**

   ```bash
   npx wrangler queues delete eh-payroll-sync-queue
   npx wrangler queues delete eh-payroll-sync-dlq
   ```

   And the leave queues, if they're there (`npx wrangler queues list`):

   ```bash
   npx wrangler queues delete eh-payroll-sync-leave-queue
   npx wrangler queues delete eh-payroll-sync-leave-dlq
   ```

6. **Delete the D1 database.** This is the step that makes it a real reset,
   and it **cannot be undone**:

   ```bash
   npx wrangler d1 delete eh-payroll-sync
   ```

   A wizard re-run creates a fresh database and writes its id into
   `.dev.vars` (`D1_DATABASE_ID`). On the manual path, replace it yourself (§5).
   The next deploy would otherwise stop, saying the database isn't on the account.

7. **The health watches.** Both check `/health`, so once the Worker is gone they
   report it as failing.
   - **The health-watch Worker**, if it was set up. For a restart, leave it: it
     says "healthy again" once the new deployment answers on the same URL. For
     good, delete it, then its KV namespace (`npx wrangler kv namespace list`
     shows the id):

     ```bash
     npx wrangler delete eh-payroll-sync-health-watch
     npx wrangler kv namespace delete --namespace-id <id>
     ```
   - **GitHub Actions**, `.github/workflows/health-watch.yml`. For a restart,
     leave it, or set the `HEALTH_URL` repository variable to the new URL. For
     good, disable it: GitHub → **Actions → Health watch → ⋯ → Disable
     workflow**.

8. **Removing for good only:**
   - **API keys:** revoke the Connecteam API key (Integrations → API Keys,
     §2a) and the Employment Hero API key (My Account → Security → API Key,
     §3). On a restart, keep them, or rotate them as
     in [Rotating keys](#rotating-keys).
   - **Integrator access:** Cloudflare → **Manage Account → Members** →
     remove the integrator (see §8).
   - **Integrator telemetry:** tell the integrator, so they close this
     client's issue on the relay. The relay itself is shared; leave it.
   - **Local files:** delete `.dev.vars` and any `setup-wizard-*.log` (they
     can name the client's accounts), or the whole clone.

**Leave these in Connecteam either way:** the custom fields (they hold the
employees' own data), the custom publisher and the alerts channel. The wizard
reuses them on a restart. Deleting them is the client's decision, not part of a
teardown.

---

## What is never stored or logged

No employee value — tax file number, bank BSB / account number / name, super
member number, leave hours — is ever written to D1 or to a log:

| Sink | Holds |
|---|---|
| `employee_map` | Connecteam userId ↔ EH employee id, timestamps, failure-cycle count, a payload **hash** |
| `onboarding_state` | assignment id, userId, status, `isWaitingApproval`, seen-at |
| `sync_log` | userId, time, outcome, and a `detail` string of field **NAMES** + status only |
| `sync_meta` | counters and timestamps ("last sweep ok", when linking was started and released) |
| `client_settings` | the field map, the field check's choices and the leave types: field names, ids and the client's own answer wording, nothing about a person |
| `unlinked_user` | userIds the link stage flagged and left unlinked, whether undecided or "don't link", and when |
| `unlinked_from` | userIds the admin unlinked, the EH employee id each was linked to, and when |
| `not_included` | userIds the admin left out of the sync, and when |
| `link_answer` | the link stage's answers until it's finished: userId, EH employee id, any EH External ID to replace, and the **NAMES** of details picked |
| `link_trial` | userIds in the linking trial, and where the audit log was when it started |
| `archived_user` | userIds the sync found archived in Connecteam, and when |
| `notice_rollup` | userId, notice kind, time, whether a Bulk summary is still to count them, and which summary picked them |
| `leave_person` | userId, last leave refresh time and how it went, when their balances were set to 0 after leaving |
| `leave_alert` | which leave alert was sent (a Connecteam request id, or its kind) and when |
| `console` logs | routed through `src/redact.ts`, which drops anything under a sensitive key |
| integrator telemetry | ids, outcomes, counts only (see §9); redacted regardless |

---

## Appendix A — Porting to a non-Cloudflare host

v1 is Cloudflare-only. The Worker binds directly to four Cloudflare primitives; a
port replaces each:

| Cloudflare primitive | Used for | Port target needs |
|---|---|---|
| **Workers** | the HTTP handler + `queue()` + `scheduled()` handlers | any serverless runtime with an HTTP entrypoint, a queue consumer hook, and a cron hook |
| **D1** (SQLite) | `employee_map`, `onboarding_state`, `sync_log`, `sync_meta` | any SQL database; rewrite `src/db/store.ts` (drizzle) and the `migrations/` runner |
| **Queues** | the Sync pipeline: retry, backoff, dead-letter → System alert | a managed queue (SQS, QStash, Pub/Sub) with a DLQ, or the "D1 job table drained by cron" pattern discussed during design |
| **Cron Triggers** (`* * * * *`) | the 1-minute approval sweep | any 1-minute scheduler |

`src/sync/consumer.ts` (`runSyncJob`, `handleDeadLetter`), `src/sync/*`,
`src/mapping/*`, `src/eh/*`, `src/connecteam/*` and `src/webhook/*` are
platform-agnostic and carry over unchanged — only `src/index.ts`, `src/db/store.ts`,
`wrangler.jsonc` and the test harness are Cloudflare-shaped. Estimate a
multi-week effort; there is no client demand for it yet.
