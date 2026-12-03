#!/bin/bash
# Experiment for PR "experiment: HMR first config event on macOS" (not for merge).
# Repeats the two macOS-flaky HMR cases for a wall-clock budget and counts failures.
# usage: hmr-vitest-loop.sh <label> <minutes>
set -u
label=$1; minutes=$2
end=$(( $(date +%s) + minutes * 60 ))
runs=0; failed=0
mkdir -p hmr-vitest-failures
while [ "$(date +%s)" -lt "$end" ]; do
  runs=$((runs + 1))
  out=$(NO_COLOR=1 pnpm exec vitest run packages/boot/app-boot/tests/hmr-config.spec.ts packages/boot/app-boot/tests/user-patches.spec.ts \
    -t 'observes add, change, and unlink outside its module roots|watches add, failure, recovery, and removal through transactional HMR' 2>&1)
  if ! echo "$out" | grep -qE 'Tests +2 passed'; then
    failed=$((failed + 1))
    echo "$out" > "hmr-vitest-failures/$label-$runs.log"
    echo "$out" | grep -E 'FAIL|Error:' | head -4
  fi
done
summary="{\"label\":\"$label\",\"vitestRuns\":$runs,\"failedRuns\":$failed}"
echo "$summary"
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && printf '```json\n%s\n```\n' "$summary" >> "$GITHUB_STEP_SUMMARY"
exit 0
