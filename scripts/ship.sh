#!/usr/bin/env bash
# bun run check: types + tests. No side effects.
# bun run ship:  check, deploy the committed tree, move the git tag `live` to it, then smoke-test the live site.
#                What the next deploy adds: git log --oneline live..HEAD
# scripts/ship.sh smoke: only the live checks.
# Deploying is an outward action: agents ask the user before running ship.
set -euo pipefail
cd "$(dirname "$0")/.."
SITE=https://glasses.haoli-agi.com
WRANGLER=./node_modules/.bin/wrangler

check() {
  bun run typecheck
  bun run test
}

# The edge serves the previous version for up to ~30 s after a deploy, so each check retries for 60 s.
expect_code() { # expect_code <code> <path>
  local want=$1 path=$2 got=
  for _ in $(seq 12); do
    got=$(curl -s -o /dev/null -w '%{http_code}' "$SITE$path")
    if [ "$got" = "$want" ]; then echo "ok   $want $path"; return 0; fi
    sleep 5
  done
  echo "FAIL $path: want $want, got $got"; return 1
}
expect_json_key() { # expect_json_key <path> <key>
  for _ in $(seq 12); do
    if curl -s "$SITE$1" | python3 -I -c "import json,sys; sys.exit(0 if '$2' in json.load(sys.stdin) else 1)" 2>/dev/null; then
      echo "ok   $1 has '$2'"; return 0
    fi
    sleep 5
  done
  echo "FAIL $1 lacks '$2'"; return 1
}

smoke() {
  local fail=0
  expect_code 200 / || fail=1
  expect_code 200 /api/health || fail=1
  expect_json_key /api/health sources || fail=1
  expect_code 200 '/api/items?limit=1' || fail=1
  expect_code 400 '/api/items?since=nope' || fail=1
  expect_code 404 /api/nope || fail=1
  if [ "$fail" = 1 ]; then echo "Live checks failed."; return 1; fi
}

case "${1:-}" in
  check) check ;;
  smoke) smoke ;;
  ship)
    if [ -n "$(git status --porcelain)" ]; then
      echo "Uncommitted changes. Commit first so the live site matches a commit:"; git status --short; exit 1
    fi
    check
    echo "Deploying $(git log --oneline -1)"
    prev=$(git rev-parse --short live 2>/dev/null || true)
    "$WRANGLER" deploy
    git tag -f live >/dev/null && echo "git tag live -> $(git rev-parse --short HEAD)"
    smoke || { echo "To roll back: $WRANGLER rollback${prev:+ && git tag -f live $prev}"; exit 1; } ;;
  *) echo "usage: scripts/ship.sh check|ship|smoke"; exit 2 ;;
esac
