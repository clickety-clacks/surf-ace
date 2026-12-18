#!/bin/bash
# Temporary diagnostic monitor for the iPad test job. Not for merge.
# Runs beside the job's commands, records machine state, and publishes the
# record to a pull request comment so it survives a runner that stops
# reporting. It never blocks on the processes it observes.
set -uo pipefail

DIAG="$RUNNER_TEMP/diag"; mkdir -p "$DIAG"
XLOG="$DIAG/xcodebuild.log"; HB="$DIAG/heartbeat.log"; touch "$XLOG" "$HB"
START=${DIAG_START:-$(date +%s)}
API="repos/$GITHUB_REPOSITORY"
REPORTS="$HOME/Library/Logs/DiagnosticReports"

note() { echo "DIAG $(date -u +%H:%M:%S) +$(( $(date +%s) - START ))s $*" >> "$HB"; }

bounded() { # bounded <seconds> cmd...  (only for commands this user owns)
  local s=$1; shift
  "$@" & local p=$!
  ( sleep "$s"; kill -9 $p 2>/dev/null ) >/dev/null 2>&1 & local k=$!
  wait $p 2>/dev/null; local rc=$?
  kill $k 2>/dev/null; wait $k 2>/dev/null
  return $rc
}

publish_now() {
  local id="" body
  [ -f "$DIAG/comment-id" ] && id=$(cat "$DIAG/comment-id")
  body=$(printf '%s\n```\n%s\n```\n' "iPad job machine state, run $GITHUB_RUN_ID attempt $GITHUB_RUN_ATTEMPT (updated in place)" "$(tail -c 60000 "$HB")")
  if [ -z "$id" ]; then
    bounded 240 gh api -X POST "$API/issues/$PR_NUMBER/comments" -f body="$body" --jq .id > "$DIAG/comment-id.new" 2>/dev/null && mv "$DIAG/comment-id.new" "$DIAG/comment-id"
  else
    bounded 240 gh api -X PATCH "$API/issues/comments/$id" -f body="$body" >/dev/null 2>&1
  fi
  return 0
}
publish() { # never blocks the caller; one publisher at a time
  if [ -f "$DIAG/publisher" ] && kill -0 "$(cat "$DIAG/publisher")" 2>/dev/null; then return 0; fi
  ( publish_now ) >/dev/null 2>&1 &
  echo $! > "$DIAG/publisher"
}

light() {
  local tests last phase
  tests=$(grep -c "^Test Case .* started" "$XLOG" 2>/dev/null); tests=${tests:-0}
  last=$(grep -E "^Test Case .* started" "$XLOG" | tail -1 | sed -E 's/.*-\[SurfAceTests\.[A-Za-z]+ ([^]]+)\].*/\1/' | cut -c1-48)
  phase=$(cat "$DIAG/phase" 2>/dev/null || echo "-")
  note "phase=$phase tests=$tests last='${last:-}' load=$(sysctl -n vm.loadavg | tr -d '{}' | awk '{print $1"/"$2"/"$3}') cpu_us_sy_id=[$(iostat -n 0 -c 2 -w 2 2>/dev/null | awk 'END{print $1"/"$2"/"$3}')] procs=$(ps -A | wc -l | tr -d ' ') pressure=$(sysctl -n kern.memorystatus_vm_pressure_level 2>/dev/null) swapused=$(sysctl -n vm.swapusage | awk '{print $6}') crashreports=$(ls "$REPORTS" 2>/dev/null | wc -l | tr -d ' ') $(vm_stat | tr -d '.' | awk -F: '/Pages free|occupied by compressor|Pageouts/{v=$2; gsub(/ /,"",v); k=$1; gsub(/Pages /,"",k); gsub(/ /,"_",k); printf "%s=%s ",k,v}')"
}
top_cpu() {
  ps -Ao pcpu,rss,comm -r | awk 'NR>1 && NR<=11 {c=$1; r=$2; $1=""; $2=""; sub(/^ +/,""); n=split($0,a,"/"); printf "%s%s(%s%%,%sMB)", (NR>2?" ":""), substr(a[n],1,28), c, int(r/1024)}' | sed 's/^/DIAG    top /' >> "$HB"
  echo >> "$HB"
}
spawned() { # names of processes created since the previous call, most frequent first
  ps -Ao pid,comm | awk 'NR>1 {pid=$1; $1=""; sub(/^ +/,""); n=split($0,a,"/"); nm=substr(a[n],1,30); gsub(/ /,"_",nm); print pid, nm}' | sort > "$DIAG/ps.new"
  if [ -f "$DIAG/ps.old" ]; then
    comm -13 "$DIAG/ps.old" "$DIAG/ps.new" | awk '{c[$2]++} END{for(k in c) print c[k], k}' | sort -rn | head -12 | awk '{printf " %s*%s", $2, $1}' | sed 's/^/DIAG    spawned since last tick:/' >> "$HB"
    echo >> "$HB"
  fi
  mv "$DIAG/ps.new" "$DIAG/ps.old"
}
crashes() {
  ls "$REPORTS" 2>/dev/null | sed -E 's/[-_][0-9]{4}-[0-9]{2}-[0-9]{2}.*$//' | sort | uniq -c | sort -rn | head -25 | awk '{printf " %s*%s", $2, $1}' | sed 's/^/DIAG    crash reports by process:/' >> "$HB"
  echo >> "$HB"
}

summary() {
  note "summary"
  grep -E "^Test Case .* (passed|failed) \(" "$XLOG" | sed -E 's/^Test Case .-\[SurfAceTests\.([^]]+)\]. (passed|failed) \(([0-9.]+) seconds\)\.?/\3 \2 \1/' | sort -rn | head -10 | sed 's/^/DIAG    slow /' >> "$HB"
  grep -E "Executed [0-9]+ tests" "$XLOG" | tail -1 | sed 's/^/DIAG   /' >> "$HB"
  grep -E "IdleExit|nresponsive|seconds to launch|\*\* TEST|\*\* BUILD" "$XLOG" | cut -c1-170 | sed 's/^/DIAG    ev /' >> "$HB"
  light; top_cpu; crashes
  ls -t "$REPORTS" 2>/dev/null | awk '{k=$0; sub(/[-_][0-9][0-9][0-9][0-9]-.*/,"",k); if(!seen[k]++) print}' | head -6 | while read -r f; do
    echo "DIAG    report $f: $(grep -m 8 -E '"procPath"|"type"|"signal"|"indicator"|"namespace"|"parentProc"' "$REPORTS/$f" 2>/dev/null | tr -s ' \n' ' ' | cut -c1-420)" >> "$HB"
  done
  mkdir -p "$DIAG/reports"; ls -t "$REPORTS" 2>/dev/null | head -40 | while read -r f; do cp "$REPORTS/$f" "$DIAG/reports/" 2>/dev/null; done
  publish_now
}

case "${1:-monitor}" in
  monitor)
    sudo -n renice -n -15 -p $$ >/dev/null 2>&1
    note "host: $(sysctl -n hw.ncpu) cpus, $(( $(sysctl -n hw.memsize) / 1073741824 )) GiB, macOS $(sw_vers -productVersion), $(sysctl -n machdep.cpu.brand_string 2>/dev/null); crash reports at start: $(ls "$REPORTS" 2>/dev/null | wc -l | tr -d ' ')"
    tick=0
    while [ ! -f "$DIAG/done" ]; do
      light
      spawned
      [ $((tick % 3)) -eq 0 ] && top_cpu
      [ $((tick % 6)) -eq 5 ] && crashes
      publish
      tick=$((tick+1))
      sleep 15
    done
    ;;
  phase) echo "$2" > "$DIAG/phase"; note "=== phase: $2" ;;
  finish) touch "$DIAG/done"; sleep 1; note "exit=$2"; summary ;;
esac
