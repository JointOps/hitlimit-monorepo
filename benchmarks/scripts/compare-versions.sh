#!/usr/bin/env bash
# Measures a published hitlimit version against the working tree on one machine: the same
# benchmark files, dependencies and databases, with only packages/*/dist swapped.
#
# The two take turns in the order old new new old, so a machine that slows down or speeds up
# along the way does not favour either. Every turn is a new process and a new database.
#
# Usage: scripts/compare-versions.sh <old version> <store> [turns each, even; default 4]
#   Build both packages first. Memory and SQLite run every framework; the other stores run
#   at store level, where the framework's own time does not hide a difference.
#   Results: results/compare/<store>/<old|new>-<turn>/<file>.json
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(cd .. && pwd)
OLD=${1:?old version, e.g. 2.0.0}
STORE=${2:?store, e.g. memory}
TURNS=${3:-4}
if ! [[ $TURNS =~ ^[1-9][0-9]*$ ]] || (( TURNS % 2 )); then echo "turns must be an even number" >&2; exit 2; fi

WORK=$(mktemp -d)
OUT="results/compare/$STORE"
if [ -e "$OUT" ]; then echo "$OUT already exists: move it away first" >&2; exit 2; fi

# The dist folders are moved, not linked: the store clients resolve from packages/*/node_modules
current=new
use() {
  [ "$current" = "$1" ] && return 0
  for pkg in hitlimit hitlimit-bun; do
    mv "$ROOT/packages/$pkg/dist" "$WORK/$pkg-$current"
    mv "$WORK/$pkg-$1" "$ROOT/packages/$pkg/dist"
  done
  current=$1
}
trap 'rc=$?; use new; rm -rf "$WORK"; exit $rc' EXIT

for pkg in hitlimit hitlimit-bun hitlimit-types; do
  mkdir "$WORK/npm-$pkg"
  (cd "$WORK/npm-$pkg" && npm pack --silent "@joint-ops/$pkg@$OLD" >/dev/null && tar xzf ./*.tgz)
done
for pkg in hitlimit hitlimit-bun; do
  mv "$WORK/npm-$pkg/package/dist" "$WORK/$pkg-old"
  # The old build must find the types package it was released with, not the working tree's
  mkdir -p "$WORK/$pkg-old/node_modules/@joint-ops"
  cp -R "$WORK/npm-hitlimit-types/package" "$WORK/$pkg-old/node_modules/@joint-ops/hitlimit-types"
done

case $STORE in
  memory|sqlite) pattern="*/hitlimit/$STORE.ts" ;;
  *) pattern="*/store/hitlimit/$STORE.ts" ;;
esac
files=()
while IFS= read -r f; do files+=("$f"); done < <(find node bun -path "$pattern" | sort)
[ ${#files[@]} -gt 0 ] || { echo "no benchmark files for $STORE" >&2; exit 2; }

fresh_store() {
  rm -f ./*.db ./*.db-shm ./*.db-wal
  local profiles
  case $STORE in
    memory|sqlite) return 0 ;;
    redis-cluster) profiles=(--profile cluster) ;;
    upstash) profiles=(--profile redis --profile upstash) ;;
    *) profiles=(--profile "$STORE") ;;
  esac
  docker compose -f "$ROOT/docker-compose.yml" "${profiles[@]}" up -d --wait --wait-timeout 180 --force-recreate -V >/dev/null 2>&1
}

NEW=$(cat "$ROOT/VERSION")
for ((turn = 1; turn <= TURNS; turn++)); do
  if (( turn % 2 )); then order=(old new); else order=(new old); fi
  for side in "${order[@]}"; do
    use "$side"
    # A checksum of the build in place, so the log shows the two really were swapped
    echo "### build: $side, $(cat "$ROOT"/packages/hitlimit/dist/*.js | cksum)"
    if [ "$side" = old ]; then label="$OLD-compare"; else label="$NEW-compare"; fi
    for f in "${files[@]}"; do
      echo "### turn $turn/$TURNS $side $f"
      fresh_store
      if [[ $f == node/* ]]; then BENCH_VERSION=$label NODE_OPTIONS=--expose-gc npx tsx "$f"
      else BENCH_VERSION=$label bun "$f"; fi
      name=$(echo "${f%.ts}" | tr / -).json
      mkdir -p "$OUT/$side-$turn"
      [ -f "results/v$label/$name" ] || { echo "$f wrote no result: is $STORE reachable?" >&2; exit 1; }
      mv "results/v$label/$name" "$OUT/$side-$turn/$name"
    done
    rmdir "results/v$label"
  done
done

npx tsx scripts/compare-versions.ts "$OUT" "$OLD" "$NEW"
