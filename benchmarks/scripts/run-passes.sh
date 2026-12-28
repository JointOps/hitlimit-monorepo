#!/usr/bin/env bash
# Runs every benchmark file once per pass and keeps each pass's results apart, so
# scripts/aggregate-passes.ts can combine them:
#
#   results/v<version>/<file>.json          the latest run of each file
#   results/v<version>/runs/<pass>/<file>   the copy kept for that pass
#
# Resumable: a file that already has its copy in runs/<pass>/ is skipped, so after an
# interruption (a reboot, a killed shell) run the same command again and it carries on
# where it stopped. Only one instance runs at a time (a lock in the results folder; a
# second invocation waits for the first, including any benchmark it left running), and
# benchmarks never run in parallel. The network stores must already be up
# (docker compose --profile all --profile cluster up -d, see benchmarks/README.md); a
# file whose store is down prints "not available", writes nothing and is tried again
# on the next invocation.
#
# Usage: scripts/run-passes.sh <passes> [logfile]
#   BENCH_VERSION=2.0.0   file the run under results/v2.0.0/ (default: the VERSION file)
#   BENCH_STORES="memory redis"   only these stores (default: all, in the order below)
#   BENCH_ONLY='regex'            only files whose path matches (extended regex), e.g.
#                                 BENCH_ONLY='/hitlimit/' or BENCH_ONLY='^node/(hono|fastify)/'
#   BENCH_ALLOW_STALE_DIST=1      run even if packages/*/src is newer than the build
#   BENCH_DRY_RUN=1               only list the files each pass still has to run
set -u

cd "$(dirname "$0")/.." || exit 1
BENCH_DIR=$(pwd)
ROOT=$(cd .. && pwd)

PASSES=${1:-}
if ! [[ "$PASSES" =~ ^[1-9][0-9]*$ ]]; then
  echo "usage: $0 <passes> [logfile]" >&2
  exit 2
fi

if [ "${BENCH_SMOKE:-}" = "1" ] || [ "${BENCH_FROM_SRC:-}" = "1" ]; then
  echo "BENCH_SMOKE / BENCH_FROM_SRC are for smoke tests; unset them for a real run" >&2
  exit 2
fi

V=${BENCH_VERSION:-$(cat "$ROOT/VERSION")}
V=${V#v}
export BENCH_VERSION=$V
OUT="$BENCH_DIR/results/v$V"
mkdir -p "$OUT/runs"
LOG=${2:-$OUT/runs/run-passes.log}
STORES=${BENCH_STORES:-"memory sqlite redis valkey dragonfly kividb postgres mongodb mysql redis-cluster upstash memcached dynamodb etcd"}

log() { echo "$*" | tee -a "$LOG"; }

# Every benchmark file for one store: the core framework files (<runtime>/<framework>/<library>/<store>.ts)
# then the suites (<runtime>/<suite>/<framework>/<library>/<store>.ts)
files_for() {
  local store=$1 f
  for f in node/*/*/"$store".ts bun/*/*/"$store".ts node/*/*/*/"$store".ts bun/*/*/*/"$store".ts; do
    [ -f "$f" ] || continue
    if [ -n "${BENCH_ONLY:-}" ] && ! [[ $f =~ $BENCH_ONLY ]]; then continue; fi
    echo "$f"
  done
}

# BENCH_DRY_RUN=1: list what each pass still has to run, then stop
if [ "${BENCH_DRY_RUN:-}" = "1" ]; then
  for pass in $(seq 1 "$PASSES"); do
    n=0
    for store in $STORES; do
      for f in $(files_for "$store"); do
        name=$(echo "${f%.ts}" | tr / -).json
        [ -f "$OUT/runs/$pass/$name" ] && continue
        echo "pass $pass: $f"
        n=$((n + 1))
      done
    done
    echo "pass $pass: $n file(s) to run"
  done
  exit 0
fi

# Refuse to measure an old build: every benchmark imports packages/*/dist.
if [ "${BENCH_ALLOW_STALE_DIST:-}" != "1" ]; then
  for pkg in hitlimit hitlimit-bun; do
    dist="$ROOT/packages/$pkg/dist/index.js"
    if [ ! -f "$dist" ]; then
      echo "packages/$pkg/dist is not built. Build first (see benchmarks/README.md)." >&2
      exit 1
    fi
    newer=$(find "$ROOT/packages/$pkg/src" "$ROOT/packages/types/src" -newer "$dist" -type f | head -3)
    if [ -n "$newer" ]; then
      echo "packages/$pkg/dist is older than its source (e.g. ${newer%%$'\n'*}). Rebuild, or set BENCH_ALLOW_STALE_DIST=1." >&2
      exit 1
    fi
  done
fi

# One instance at a time. The lock is held by this shell and inherited by the benchmark
# it starts, so a benchmark left running by a killed instance keeps it until it ends.
exec 9>"$OUT/runs/.run-passes.lock"
if ! flock -n 9; then
  log "### another run-passes.sh holds the lock, waiting for it $(date +%T)"
  flock 9
fi

clean() {
  docker exec hitlimit-redis redis-cli FLUSHDB >/dev/null 2>&1
  docker exec hitlimit-valkey valkey-cli FLUSHDB >/dev/null 2>&1
  docker exec hitlimit-dragonfly redis-cli FLUSHDB >/dev/null 2>&1
  for port in 7000 7001 7002; do
    docker exec hitlimit-redis-cluster redis-cli -p $port FLUSHALL >/dev/null 2>&1
  done
  (cd "$BENCH_DIR" && npm run -s clean:kividb >/dev/null 2>&1)
  docker exec hitlimit-postgres psql -U hitlimit -d hitlimit_test -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' >/dev/null 2>&1
  docker exec hitlimit-mongodb mongosh hitlimit_test --quiet --eval 'db.dropDatabase()' >/dev/null 2>&1
  docker exec hitlimit-mysql mysqladmin -uhitlimit -phitlimit drop hitlimit_test -f >/dev/null 2>&1
  docker exec hitlimit-mysql mysqladmin -uhitlimit -phitlimit create hitlimit_test >/dev/null 2>&1
  rm -f "$BENCH_DIR"/*.db "$BENCH_DIR"/*.db-shm "$BENCH_DIR"/*.db-wal 2>/dev/null
}


log "### run-passes v$V passes=$PASSES stores=[$STORES]${BENCH_ONLY:+ only=[$BENCH_ONLY]} start $(date '+%F %T')"
for pass in $(seq 1 "$PASSES"); do
  mkdir -p "$OUT/runs/$pass"
  for store in $STORES; do
    for f in $(files_for "$store"); do
      name=$(echo "${f%.ts}" | tr / -).json
      [ -f "$OUT/runs/$pass/$name" ] && continue
      clean
      rm -f "$OUT/$name"
      log "### pass=$pass $f $(date +%T)"
      if [[ $f == node/* ]]; then
        NODE_OPTIONS='--expose-gc' timeout 1500 npx tsx "$f" >> "$LOG" 2>&1
      else
        timeout 1500 bun "$f" >> "$LOG" 2>&1
      fi
      rc=$?
      if [ $rc -eq 0 ] && [ -f "$OUT/$name" ]; then
        cp "$OUT/$name" "$OUT/runs/$pass/$name"
        log "### done pass=$pass $f"
      elif [ $rc -eq 0 ]; then
        log "### no result pass=$pass $f (store not available?)"
      else
        log "### FAILED exit=$rc pass=$pass $f"
      fi
    done
  done
  log "### PASS $pass DONE $(date +%T)"
done

# What is still missing, per pass
missing=0
for pass in $(seq 1 "$PASSES"); do
  for store in $STORES; do
    for f in $(files_for "$store"); do
      name=$(echo "${f%.ts}" | tr / -).json
      if [ ! -f "$OUT/runs/$pass/$name" ]; then
        log "### missing pass=$pass $name"
        missing=$((missing + 1))
      fi
    done
  done
done
log "### ALL DONE $(date '+%F %T'), $missing file(s) missing"
