#!/usr/bin/env bash
# Model-check the two models in this directory with TLC.
#
#   ./verify.sh          the runs that finish in seconds (a couple of minutes)
#   ./verify.sh full     adds the two two-chat runs (50 s and about 8 min)
#   ./verify.sh bounds   the two slowest runs; the second does not finish inside its cap
#
# Needs a JDK 17 or newer and tla2tools.jar in this directory (or TLA_JAR=/path/to/jar):
#   curl -L -o tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
#
# Every run passes -deadlock. Both models come to rest, and TLC's deadlock check would stop the
# search there and print a depth and a state count for a graph it never finished exploring.
#
# HOLDS is a proof for the bounds in that run's config and nothing more. VIOLATED is a real
# interleaving of the model: the trace is in out/<tag>.log and out/<tag>_TTrace_*.tla.
# UNVERIFIED means the cap was reached, so nothing is known either way.
set -u
cd "$(dirname "$0")"

JAR=${TLA_JAR:-tla2tools.jar}
WORKERS=${TLC_WORKERS:-2}
MODE=${1:-quick}
OUT=out
mkdir -p "$OUT"

[ -f "$JAR" ] || { echo "missing $JAR: see the header of this script" >&2; exit 2; }
command -v java >/dev/null || { echo "java not found: TLC needs a JDK 17 or newer" >&2; exit 2; }

printf '%-30s %-22s %-24s %s\n' run invariant verdict 'states, depth'

# run <tag> <model> <invariant> <cap-seconds> [Constant=value ...]
run() {
  local tag=$1 model=$2 inv=$3 cap=$4
  shift 4
  {
    echo 'SPECIFICATION Spec'
    echo 'CONSTANT'
    local kv
    for kv in "$@"; do printf '    %s = %s\n' "${kv%%=*}" "${kv#*=}"; done
    echo "INVARIANT $inv"
  } > "$OUT/$tag.cfg"

  timeout "$cap" java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers "$WORKERS" \
    -config "$OUT/$tag.cfg" "$model.tla" > "$OUT/$tag.log" 2>&1
  local code=$? verdict counts depth

  if grep -q 'Model checking completed. No error has been found.' "$OUT/$tag.log"; then
    verdict=HOLDS
  elif grep -q "Error: Invariant $inv is violated" "$OUT/$tag.log"; then
    verdict=VIOLATED
  elif [ "$code" -eq 124 ]; then
    verdict="UNVERIFIED (cap ${cap}s)"
  else
    verdict="STOPPED (exit $code)"
  fi

  counts=$(grep -E 'states generated, [0-9,]+ distinct states found' "$OUT/$tag.log" | tail -1 |
    sed -E 's/^([0-9,]+) states generated, ([0-9,]+) distinct states found.*/\1 generated, \2 distinct/')
  depth=$(grep -oE 'The depth of the complete state graph search is [0-9]+' "$OUT/$tag.log" |
    tail -1 | grep -oE '[0-9]+$')

  # a capped run has no completed-graph line: fall back to its last progress report
  if [ -z "$counts" ]; then
    counts=$(grep -E '^Progress' "$OUT/$tag.log" | tail -1 |
      sed -E 's/^Progress\([0-9]+\) at [^:]+: ([0-9,]+) states generated.*, ([0-9,]+) distinct states found.*/\1 generated, \2 distinct (incomplete)/')
  fi
  if [ -z "$depth" ]; then
    depth=$(grep -oE '^Progress\([0-9]+\)' "$OUT/$tag.log" | tail -1 | grep -oE '[0-9]+')
    [ -n "$depth" ] && depth="$depth (incomplete)"
  fi

  printf '%-30s %-22s %-24s %s, depth %s\n' "$tag" "$inv" "$verdict" "${counts:-no count}" "${depth:-?}"
}

# storage <tag> <invariant> <cap> <Contexts> <Tokens> <Live> <NoLocks>
storage() {
  run "$1" StorageLock "$2" "$3" "Contexts=$4" "Tokens=$5" "Live=$6" "NoLocks=$7" 'MaxClears=1'
}

# lifecycle <tag> <invariant> <cap> <Tasks> <MaxExec> <MaxSettings> <MaxSteps>
lifecycle() {
  run "$1" InstanceLifecycle "$2" "$3" "Tasks=$4" 'MaxRunning=1' "MaxExec=$5" "MaxSettings=$6" "MaxSteps=$7"
}

quick() {
  echo '--- storage: two contexts, two tokens, Web Locks everywhere'
  storage s2-lost NoLostUpdate 300 '{c1, c2}' '{t1, t2}' '{c1, c2}' '{}'
  storage s2-critical CriticalSectionLocked 300 '{c1, c2}' '{t1, t2}' '{c1, c2}' '{}'
  storage s2-resurrect NoResurrection 300 '{c1, c2}' '{t1, t2}' '{c1, c2}' '{}'
  storage s2-coherent CacheCoherent 300 '{c1, c2}' '{t1, t2}' '{c1, c2}' '{}'
  echo '--- storage: one context without Web Locks (the fallback path)'
  storage s2-nolocks NoLostUpdate 300 '{c1, c2}' '{t1, t2}' '{c1, c2}' '{c2}'
  echo '--- storage: three contexts, one token'
  storage s3-lost NoLostUpdate 300 '{c1, c2, c3}' '{t1}' '{c1, c2, c3}' '{}'
  storage s3-critical CriticalSectionLocked 300 '{c1, c2, c3}' '{t1}' '{c1, c2, c3}' '{}'
  echo '--- lifecycle: one chat'
  lifecycle l1-running MaxRunningHeld 600 '{A}' 2 1 2
  lifecycle l1-loop OneLoopPerExecutor 300 '{A}' 2 1 2
  lifecycle l1-agent OneAgentPerChat 300 '{A}' 2 1 2
  lifecycle l1-pages NoLeakedPages 300 '{A}' 2 1 2
  lifecycle l1-steps StepsBounded 300 '{A}' 2 1 2
  echo '--- lifecycle: two chats'
  lifecycle l2-agent OneAgentPerChat 300 '{A, B}' 2 1 2
  lifecycle l2-pages NoLeakedPages 300 '{A, B}' 2 1 2
}

full() {
  quick
  echo '--- lifecycle: two chats, one executor version (minutes each)'
  lifecycle l2-running-e1s1 MaxRunningHeld 1500 '{A, B}' 1 1 1
  lifecycle l2-running-e1s2 MaxRunningHeld 1800 '{A, B}' 1 1 2
}

bounds() {
  echo '--- the two slowest runs: the first finishes inside its cap, the second does not'
  storage s3-lost-2tok NoLostUpdate 900 '{c1, c2, c3}' '{t1, t2}' '{c1, c2, c3}' '{}'
  lifecycle l2-running-e2s1 MaxRunningHeld 900 '{A, B}' 2 1 1
}

case "$MODE" in
  quick) quick ;;
  full) full ;;
  bounds) bounds ;;
  *) echo "usage: $0 [quick|full|bounds]" >&2; exit 2 ;;
esac
