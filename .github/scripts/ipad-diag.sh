#!/bin/bash
# Temporary diagnostic monitor for the iPad test job. Not for merge.
# Runs beside the test command, records machine state, and publishes the
# record to a pull request comment so it survives a runner that stops
# reporting. It never blocks on the processes it observes.
set -uo pipefail

DIAG="$RUNNER_TEMP/diag"; mkdir -p "$DIAG"
XLOG="$DIAG/xcodebuild.log"; HB="$DIAG/heartbeat.log"; touch "$XLOG" "$HB"
START=${DIAG_START:-$(date +%s)}
DEADLINE_S=${DEADLINE_S:-2040}
API="repos/$GITHUB_REPOSITORY"

note() { echo "DIAG $(date -u +%H:%M:%S) +$(( $(date +%s) - START ))s $*" >> "$HB"; }

bounded() { # bounded <seconds> cmd...  (only for commands this user owns)
  local s=$1; shift
  "$@" & local p=$!
  ( sleep "$s"; kill -9 $p 2>/dev/null ) >/dev/null 2>&1 & local k=$!
  wait $p 2>/dev/null; local rc=$?
  kill $k 2>/dev/null; wait $k 2>/dev/null
  return $rc
}

publish() {
  local id="" body
  [ -f "$DIAG/comment-id" ] && id=$(cat "$DIAG/comment-id")
  body=$(printf '%s\n```\n%s\n```\n' "iPad job machine state, run $GITHUB_RUN_ID attempt $GITHUB_RUN_ATTEMPT (updated in place)" "$(tail -c 60000 "$HB")")
  if [ -z "$id" ]; then
    bounded 30 gh api -X POST "$API/issues/$PR_NUMBER/comments" -f body="$body" --jq .id > "$DIAG/comment-id.new" 2>/dev/null && mv "$DIAG/comment-id.new" "$DIAG/comment-id"
  else
    bounded 30 gh api -X PATCH "$API/issues/comments/$id" -f body="$body" >/dev/null 2>&1
  fi
  return 0
}

light() {
  local tests last phase
  tests=$(grep -c "^Test Case .* started" "$XLOG" 2>/dev/null); tests=${tests:-0}
  last=$(grep -E "^Test Case .* started" "$XLOG" | tail -1 | sed -E 's/.*-\[SurfAceTests\.[A-Za-z]+ ([^]]+)\].*/\1/' | cut -c1-48)
  phase=$(cat "$DIAG/phase" 2>/dev/null || echo "-")
  note "phase=$phase tests=$tests last='${last:-}' load=$(sysctl -n vm.loadavg | tr -d '{}' | awk '{print $1"/"$2"/"$3}') cpu_us_sy_id=[$(iostat -n 0 -c 2 -w 2 2>/dev/null | awk 'END{print $1"/"$2"/"$3}')] pressure=$(sysctl -n kern.memorystatus_vm_pressure_level 2>/dev/null) swapused=$(sysctl -n vm.swapusage | awk '{print $6}') $(vm_stat | tr -d '.' | awk -F: '/Pages free|occupied by compressor|Pageouts/{v=$2; gsub(/ /,"",v); k=$1; gsub(/Pages /,"",k); gsub(/ /,"_",k); printf "%s=%s ",k,v}')"
}
top_cpu() {
  ps -Ao pcpu,rss,comm -r | awk 'NR>1 && NR<=9 {n=split($0,a,"/"); printf "%s%s(%s%%,%sMB)", (NR>2?" ":""), substr(a[n],1,28), $1, int($2/1024)}' | sed 's/^/DIAG    top /' >> "$HB"
  echo >> "$HB"
}

summary() {
  note "summary"
  grep -E "^Test Case .* (passed|failed) \(" "$XLOG" | sed -E 's/^Test Case .-\[SurfAceTests\.([^]]+)\]. (passed|failed) \(([0-9.]+) seconds\)\.?/\3 \2 \1/' | sort -rn | head -10 | sed 's/^/DIAG    slow /' >> "$HB"
  grep -E "Executed [0-9]+ tests" "$XLOG" | tail -1 | sed 's/^/DIAG   /' >> "$HB"
  grep -E "IdleExit|nresponsive|seconds to launch|\*\* TEST|\*\* BUILD" "$XLOG" | cut -c1-170 | sed 's/^/DIAG    ev /' >> "$HB"
  light; top_cpu; publish
}

case "${1:-monitor}" in
  monitor)
    note "host: $(sysctl -n hw.ncpu) cpus, $(( $(sysctl -n hw.memsize) / 1073741824 )) GiB, macOS $(sw_vers -productVersion), $(sysctl -n machdep.cpu.brand_string 2>/dev/null)"
    tick=0
    while [ ! -f "$DIAG/done" ]; do
      light
      [ $((tick % 4)) -eq 0 ] && top_cpu
      [ $((tick % 2)) -eq 0 ] && publish
      tick=$((tick+1))
      if [ $(( $(date +%s) - START )) -ge "$DEADLINE_S" ] && [ ! -f "$DIAG/deadline" ]; then
        touch "$DIAG/deadline"
        note "deadline ${DEADLINE_S}s reached: stopping xcodebuild and the simulator"
        pkill -9 -x xcodebuild 2>/dev/null
        bounded 60 xcrun simctl shutdown all >/dev/null 2>&1
        publish
      fi
      sleep 20
    done
    ;;
  phase) echo "$2" > "$DIAG/phase"; note "=== phase: $2" ;;
  finish) touch "$DIAG/done"; sleep 1; note "test command exit=$2"; summary ;;
esac
