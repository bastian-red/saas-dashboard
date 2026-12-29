#!/usr/bin/env bash
#
# The E2E lane: build in production mode, reseed, start all four processes
# (api, web, ingest, aggregator), run Playwright. Arguments go straight to
# `playwright test`.
#
# This lane supplies its own environment and starts the apps directly, bypassing
# turbo -- which is exactly why it proves nothing about whether the documented
# `pnpm dev` works. That is scripts/dev-smoke.sh's job, and it strips the
# environment first.
#
# The per-visitor budgets run at their DOCUMENTED value (.env.example). Lifting the
# sign-in budget "so tests are not rate-limited" is how a sibling repo hid a throttler
# that capped every route. Instead each spec's browser carries its own
# X-Forwarded-For (e2e/fixtures.ts), the web server forwards it, and the API
# (trust proxy = 1 hop) keys the per-address budgets on it, the way real
# traffic from many people is keyed.
#
# Usage: ./scripts/e2e.sh [playwright args...]
#        E2E_API_PORT=4010 E2E_WEB_PORT=3010 ./scripts/e2e.sh   (when 4000/3000 are taken)
set -euo pipefail
set -m # each background job leads its own process group, so cleanup kills the whole tree

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

LOG_DIR="${LOG_DIR:-/tmp/saas-e2e}"
mkdir -p "$LOG_DIR"
API_LOG="$LOG_DIR/api.log"
WEB_LOG="$LOG_DIR/web.log"
INGEST_LOG="$LOG_DIR/ingest.log"
AGG_LOG="$LOG_DIR/aggregator.log"
API_PID=""
WEB_PID=""
INGEST_PID=""
AGG_PID=""
WAIT_SECONDS="${WAIT_SECONDS:-90}"

cleanup() {
  for pid in "$WEB_PID" "$API_PID" "$INGEST_PID" "$AGG_PID"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill -- -"$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT

# Caller env > .env > .env.example (scripts/load-env.sh says why).
# E2E_API_PORT / E2E_WEB_PORT move the lane off 4000 / 3000, which another
# project's containers may hold. Each sets the port AND every URL .env derives
# from it: .env names those URLs literally, so a bare API_PORT=4010 would move
# the server and leave the web app, Auth.js and Playwright on the old port.
# Set before load-env.sh, because the caller's environment wins there.
if [[ -n "${E2E_API_PORT:-}" ]]; then
  export API_PORT="$E2E_API_PORT" API_BASE_URL="http://localhost:${E2E_API_PORT}"
fi
if [[ -n "${E2E_WEB_PORT:-}" ]]; then
  export WEB_PORT="$E2E_WEB_PORT" APP_BASE_URL="http://localhost:${E2E_WEB_PORT}"
  export AUTH_URL="$APP_BASE_URL"
fi

# shellcheck source=scripts/load-env.sh
. scripts/load-env.sh
# The specs are one seeded account, signing in dozens of times and reading as fast as the
# machine draws pages: a fast runner spent that person's 240 requests a minute, and every
# page failed until the minute was over. So the two limits counted per account are lifted,
# and the integration lane spends both. The one per visitor is the documented one, whatever
# an old .env says: auth.spec.ts runs it out.
export RATE_LIMIT_ACCOUNT=100000
export RATE_LIMIT_GLOBAL=100000
export RATE_LIMIT_AUTH=10

[[ -n "${AUTH_SECRET:-}" ]] || export AUTH_SECRET=ci-secret-at-least-32-characters-long
[[ -n "${BILLING_MOCK_SECRET:-}" ]] || export BILLING_MOCK_SECRET=ci-billing-mock-secret-32-chars-x
export BILLING_DRIVER=mock
export PORT=""

check_reachable() {
  local url="$1" label="$2" host port
  if [[ ! "$url" =~ ^[a-z+]+://([^@/]*@)?([^:/?#]+):([0-9]+) ]]; then
    return 0
  fi
  host="${BASH_REMATCH[2]}"
  port="${BASH_REMATCH[3]}"
  if ! (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null; then
    echo "${label} is not reachable at ${host}:${port}. Start the datastores:" >&2
    echo "  docker compose -f infra/docker-compose.yml up -d" >&2
    return 1
  fi
}
failed=0
check_reachable "$DATABASE_URL" Postgres || failed=1
check_reachable "$REDIS_URL" Redis || failed=1
[[ $failed -eq 0 ]] || exit 1

# Refuse to run against something already listening: the suite would test that
# instead, with whatever environment and build it happens to have.
for url in "${API_BASE_URL}/health" "${APP_BASE_URL}/sign-in" "${INGEST_INTERNAL_URL}/health" "${AGGREGATOR_INTERNAL_URL}/health"; do
  if curl -sf -o /dev/null "$url" 2>/dev/null; then
    echo "Something is already serving ${url}. Stop it first (pnpm dev?)." >&2
    exit 1
  fi
done

echo "==> Building (production)"
NODE_ENV=production pnpm build >"$LOG_DIR/build.log" 2>&1 || {
  tail -40 "$LOG_DIR/build.log" >&2
  exit 1
}

echo "==> Applying migrations and seeding"
pnpm --filter @saas/db run migrate:deploy >"$LOG_DIR/migrate.log" 2>&1 || {
  tail -30 "$LOG_DIR/migrate.log" >&2
  exit 1
}
# The seed resets its own workspaces, so a previous run's lanes, members and
# plan changes never decide this run's outcome. Specs that change things do
# it in workspaces they create themselves.
pnpm --filter @saas/db run seed >"$LOG_DIR/seed.log" 2>&1 || {
  tail -30 "$LOG_DIR/seed.log" >&2
  exit 1
}

echo "==> Starting api, web, ingest, aggregator (logs in ${LOG_DIR})"
node apps/api/dist/main.js >"$API_LOG" 2>&1 &
API_PID=$!
node services/ingest/dist/main.js >"$INGEST_LOG" 2>&1 &
INGEST_PID=$!
node services/aggregator/dist/main.js >"$AGG_LOG" 2>&1 &
AGG_PID=$!
(cd apps/web && exec node_modules/.bin/next start -p "$WEB_PORT") >"$WEB_LOG" 2>&1 &
WEB_PID=$!

wait_for() {
  local url="$1" name="$2" pid="$3" log="$4"
  local i
  for ((i = 0; i < WAIT_SECONDS; i++)); do
    if curl -sf -o /dev/null "$url" 2>/dev/null; then return 0; fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "${name} exited during startup. Last 30 lines of ${log}:" >&2
      tail -30 "$log" >&2
      exit 1
    fi
    sleep 1
  done
  echo "${name} never came up at ${url} within ${WAIT_SECONDS}s. Last 30 lines of ${log}:" >&2
  tail -30 "$log" >&2
  exit 1
}
wait_for "${API_BASE_URL}/health" api "$API_PID" "$API_LOG"
wait_for "${INGEST_INTERNAL_URL}/health" ingest "$INGEST_PID" "$INGEST_LOG"
wait_for "${AGGREGATOR_INTERNAL_URL}/health" aggregator "$AGG_PID" "$AGG_LOG"
wait_for "${APP_BASE_URL}/sign-in" web "$WEB_PID" "$WEB_LOG"

echo "==> Running Playwright"
pnpm --filter @saas/e2e exec playwright test "$@"
