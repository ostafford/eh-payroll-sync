# eh-payroll-sync: health watch

A small standalone Cloudflare Worker that checks one deployment's `GET /health`
every 10 minutes and posts to a chat webhook when something is wrong. It isn't
part of the sync: it has its own Worker, holds no Connecteam or Employment Hero
key, and only reads.

It exists because the sync reports its own trouble through Connecteam, so a
broken Connecteam key breaks that report too. The GitHub Actions watch
(`.github/workflows/health-watch.yml`) was meant to catch that, but GitHub
started it only 2 to 5 times a day in November 2026 and not at all after
28-11-2026.

## What it says

It fails on the same things as the GitHub watch: no answer, any status but 200,
`ok` not `true`, no successful sweep in the last 15 minutes, or a broken employee
record. It looks twice, 20 seconds apart, before it says anything.

| When | Message |
|---|---|
| The very first run | "health watch is on", so you know the webhook works |
| A problem starts, or turns into a different one | What's wrong |
| It's still going a day later | One reminder a day |
| It's over | "healthy again", and how long it lasted |
| Everything is fine | Nothing |

Messages hold statuses, counts and ages only, never employee details.

## Set it up (once)

You need a webhook that takes a POST of `{ "text": "..." }`, such as a Slack
[incoming webhook](https://api.slack.com/messaging/webhooks) for the channel you
want. Anyone who has its address can post there, so treat it as a password.

1. Check that `HEALTH_URL` in `wrangler.jsonc` is the deployment to watch.
2. Store the webhook, then deploy:

   ```bash
   cd health-watch
   npm ci
   npx wrangler secret put ALERT_WEBHOOK_URL
   npx wrangler deploy
   ```

   If the first command says the Worker doesn't exist yet, let it create one.
3. Within 10 minutes the channel should get "health watch is on". If it doesn't,
   run `npx wrangler tail eh-payroll-sync-health-watch` and wait for the next run.

The first deploy also creates a KV namespace and writes its id into
`wrangler.jsonc`. Undo that edit with `git checkout wrangler.jsonc`, or a later
`git pull` can stop on it. The Worker stays linked to the namespace.

## What it can't see

It runs on Cloudflare, like the sync, so a Cloudflare outage or a problem with
the account stops both. If this Worker itself stops, nothing says so. Its last
runs are in the Cloudflare dashboard, under the Worker's **Logs**.

## Develop

```bash
npm test            # no network
npm run typecheck
cp .dev.vars.example .dev.vars && npm run dev
```
