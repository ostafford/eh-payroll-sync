#!/usr/bin/env bash
#
# Pull the latest code, re-run the checks, apply any new D1 migrations, and
# redeploy. For the client's technical person or the integrator on a support
# call. Non-interactive; fails loudly on any step. Safe to re-run.
#
#   ./scripts/update.sh
#
set -euo pipefail
cd "$(dirname "$0")/.."

grep -q '"name": "eh-payroll-sync"' package.json 2>/dev/null \
  || { echo "run this from the eh-payroll-sync repo root" >&2; exit 1; }

echo "▸ pulling latest code"
git pull --ff-only

echo "▸ installing dependencies"
npm ci

echo "▸ running the test suite"
npm test

# The deploy config comes from wrangler.jsonc + .dev.vars, checked against the
# Cloudflare account and the live Worker before anything changes. Never
# deploy wrangler.jsonc itself: it is the blank template. A Worker from before
# linking has no BASELINE_KEY: this puts one (kept in .dev.vars), and never
# replaces one it has (#172).
echo "▸ building the deploy config and checking it against the live Worker"
npm run --silent deploy:config -- --check-live --put-baseline-key

# Leave balances (ADR-0017): the built config names their queues only when they
# aren't off, and a deploy that names a queue that doesn't exist fails.
if grep -q eh-payroll-sync-leave-queue wrangler.deploy.json; then
  echo "▸ making sure the leave queues exist"
  for queue in eh-payroll-sync-leave-queue eh-payroll-sync-leave-dlq; do
    npx --yes wrangler queues info "$queue" >/dev/null 2>&1 || npx --yes wrangler queues create "$queue"
  done
fi

echo "▸ applying new D1 migrations (remote)"
npx --yes wrangler d1 migrations apply eh-payroll-sync --remote --config wrangler.deploy.json

# After the migrations, which make the table, and before the new Worker, which reads it (ADR-0019).
echo "▸ saving the field map and other settings in the sync's database, if they aren't there yet"
settings_out=$(npm run --silent save-settings -- --if-missing) \
  || { printf '%s\n' "$settings_out"; echo "the settings couldn't be saved, so nothing was deployed: see the error above" >&2; exit 1; }
[[ -z "$settings_out" ]] || printf '%s\n' "$settings_out"

echo "▸ deploying"
deploy_out=$(npx --yes wrangler deploy --config wrangler.deploy.json 2>&1) \
  || { printf '%s\n' "$deploy_out" >&2; echo "the deploy failed: see the error above" >&2; exit 1; }
printf '%s\n' "$deploy_out"

# From the config, not /health: the old Worker can still answer just after a deploy.
version=$(node -p 'JSON.parse(require("fs").readFileSync("wrangler.deploy.json", "utf8")).vars.DEPLOYED_COMMIT')

# No match is fine: a copy on its own domain may print no workers.dev address (#273).
url=$(printf '%s' "$deploy_out" | grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -1 || true)
if [[ -n "$url" ]]; then
  echo "▸ health check: $url/health"
  # No -f: a sync that isn't ok answers 503, with what is wrong in the body (#275).
  # A time limit: the deploy is done, so a silent address mustn't hold the update here (#286).
  curl -sS --max-time 5 "$url/health" \
    | node -e '
      let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
        let h = null; try { h = JSON.parse(s); } catch {}
        if (typeof h?.ok !== "boolean") {
          console.error("  couldn\u0027t read /health:", s.trim() ? "it answered " + JSON.stringify(s.trim().slice(0, 200)) : "no answer");
          process.exit(1);
        }
        if (!h.ok) { console.error("  /health not ok:", JSON.stringify(h)); process.exit(1); }
        console.log("  ok — d1:", h.d1, "fieldMap:", h.fieldMap);
      });' \
    || { echo "the health check failed, but the new version is deployed (version: $version): open $url/health to see whether the sync is well" >&2; exit 1; }
else
  echo "  (couldn't read the sync's address from the deploy output: check it by hand by opening /health on the address the sync uses, such as your own domain)" >&2
fi

if grep -q '^!' <<< "$settings_out"; then
  echo "! The settings on this computer aren't the ones the sync uses: see \"saving the field map\" above"
fi
echo "✓ update complete (version: $version)"
