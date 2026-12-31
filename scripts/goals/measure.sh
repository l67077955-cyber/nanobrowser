#!/usr/bin/env bash
# Baseline measurement for GOALS.md (G1-G3): the real Jev fast path and the real Navigator model (Token Hub).
#
#   scripts/goals/measure.sh [outfile]
#
# Keys come from live-env.py (nanobrowser's own settings and ~/.config/tokenhub/key); nothing is printed.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${1:-$ROOT/verification/goals/$(date -u +%Y%m%dT%H%M%SZ)-baseline.json}
mkdir -p "$(dirname "$OUT")"
cd "$ROOT/chrome-extension"
eval "$(python3 "$ROOT/scripts/goals/live-env.py")"
NB_LIVE=1 NB_LIVE_OUT="$OUT" pnpm vitest run src/background/agent/engines/__tests__/liveGoals.test.ts --reporter=dot
echo "wrote $OUT"
