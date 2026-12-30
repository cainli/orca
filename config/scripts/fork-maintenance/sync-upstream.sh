#!/usr/bin/env bash
# Sync this fork with upstream stablyai/orca without downloading the ~7GB history.
# Server-side merge on GitHub, then a shallow fetch and per-branch rebases.
# Conflict? Fix by hand, `git rebase --continue`, then re-run with --continue.
set -euo pipefail
cd "$(dirname "$0")/../.."

UPSTREAM="${ORCA_UPSTREAM:-stablyai/orca}"
FORK="${ORCA_FORK:-cainli/orca}"
BASE_BRANCH=feat/npm-release
FEATURE_BRANCH=feat/wecom-bot
# Depth must span the last sync point or merge-base fails and rebase replays upstream history.
DEPTH="${ORCA_SYNC_DEPTH:-500}"

command -v gh >/dev/null || { echo "gh CLI required"; exit 1; }
git diff --quiet || { echo "working tree dirty; commit or stash first"; exit 1; }

step() { printf '\n== %s ==\n' "$1"; }

step "1/5 server-side sync of $FORK main from $UPSTREAM (no local download)"
gh repo sync "$FORK" --source "$UPSTREAM"

step "2/5 shallow fetch of origin/main (depth $DEPTH)"
git fetch origin main --depth "$DEPTH"

step "3/5 rebase $BASE_BRANCH onto origin/main"
git checkout "$BASE_BRANCH"
git rebase origin/main

step "4/5 rebase $FEATURE_BRANCH onto $BASE_BRANCH"
git checkout "$FEATURE_BRANCH"
git rebase "$BASE_BRANCH"

if [ "${1:-}" = "--no-push" ]; then
  step "5/5 push skipped (--no-push)"
else
  step "5/5 push rebased branches (force-with-lease)"
  git push --force-with-lease origin "$BASE_BRANCH" "$FEATURE_BRANCH"
fi

git log --oneline -3
echo "sync complete; remember rebuilds: pnpm build:cli / build:orcad-template --targets darwin-arm64"
