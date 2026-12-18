#!/bin/bash
# Temporary diagnostic wrapper for the iPad test job. Not for merge.
# Runs the unchanged test command, records machine state while it runs, and
# publishes that record to a pull request comment so it survives a runner
# that stops reporting.
set -uo pipefail

DIAG="$RUNNER_TEMP/diag"; mkdir -p "$DIAG"
XLOG="$DIAG/xcodebuild.log"; HB="$DIAG/heartbeat.log"; : > "$XLOG"; : > "$HB"
START=$(date +%s)
DEADLINE_S=${DEADLINE_S:-1680}
API="repos/$GITHUB_REPOSITORY"

note() { echo "DIAG $(date -u +%H:%M:%S) +$(( $(date +%s) - START ))s $*" | tee -a "$HB"; }

bounded() { # bounded <seconds> cmd...
  local s=$1; shift
  "$@" & local p=$!
  ( sleep "$s"; kill -9 $p 2>/dev/null ) >/dev/null 2>&1 & local k=$!
  wait $p 2>/dev/null; local rc=$?
  kill $k 2>/dev/null; wait $k 2>/dev/null
  return $rc
}

HB_COMMENT=""
publish_heartbeat() {
  local body; body=$(printf '%s\n```\n%s\n```\n' "iPad job machine state, run $GITHUB_RUN_ID attempt $GITHUB_RUN_ATTEMPT (updated in place)" "$(tail -c 58000 "$HB")")
  if [ -z "$HB_COMMENT" ]; then
    HB_COMMENT=$(bounded 30 gh api -X POST "$API/issues/$PR_NUMBER/comments" -f body="$body" --jq .id 2>/dev/null || true)
  else
    bounded 30 gh api -X PATCH "$API/issues/comments/$HB_COMMENT" -f body="$body" >/dev/null 2>&1 || true
  fi
}
publish_file() { # publish_file <title> <file>
  local body; body=$(printf '%s\n```\n%s\n```\n' "$1 (run $GITHUB_RUN_ID attempt $GITHUB_RUN_ATTEMPT)" "$(head -c 60000 "$2")")
  bounded 30 gh api -X POST "$API/issues/$PR_NUMBER/comments" -f body="$body" >/dev/null 2>&1 || true
}

light() {
  local tests last probe
  tests=$(grep -c "^Test Case .* started" "$XLOG" 2>/dev/null); tests=${tests:-0}
  last=$(grep -E "^Test Case .* started" "$XLOG" | tail -1 | sed -E 's/.*-\[SurfAceTests\.([^]]+)\].*/\1/')
  probe=$(sh -c 'echo $$')
  note "tests=$tests last='${last:-}' load=$(sysctl -n vm.loadavg | tr -d '{}') procs=$(ps -A | wc -l | tr -d ' ') pidprobe=$probe swap=[$(sysctl -n vm.swapusage | tr -s ' ')] $(vm_stat | tr -d '.' | awk -F: '/Pages free|Pages active|Pages inactive|Pages wired down|occupied by compressor|Pageouts|Swapins|Swapouts/{v=$2; gsub(/ /,"",v); k=$1; gsub(/Pages /,"",k); gsub(/ /,"_",k); printf "%s=%s ",k,v}') diskfree=$(df -h / | awk 'NR==2{print $4}')"
}
top_cpu() {
  ps -Ao pid,pcpu,rss,etime,comm -r | awk 'NR>1 && NR<=9 {n=split($5,a,"/"); printf "DIAG    top pid=%s cpu=%s rss=%sMB et=%s %s\n",$1,$2,int($3/1024),$4,a[n]}' | tee -a "$HB"
}

deep() { # deep <n> <reason>
  local n=$1 out="$DIAG/deep-$1.txt"
  note "=== capture $n: $2 ==="
  {
    echo "capture $n: $2 at $(date -u +%H:%M:%S) (+$(( $(date +%s) - START ))s)"
    echo "--- last xcodebuild lines"
    grep -v -E "cfprefsd|Couldn't open" "$XLOG" | tail -12 | cut -c1-300
    echo "--- top by cpu"
    ps -Ao pid,ppid,stat,pcpu,rss,etime,comm -r | head -16 | cut -c1-200
    echo "--- top by memory"
    ps -Ao pid,rss,pcpu,etime,comm -m | head -15 | cut -c1-200
    echo "--- webkit / app / simulator processes"
    ps -Ao pid,ppid,stat,pcpu,rss,etime,command | grep -E "WebKit|WebContent|GPUExtension|NetworkingExtension|SurfAce|xctest|launchd_sim|runningboardd|backboardd|MTLCompiler|mds|CoreSimulator" | grep -v grep | cut -c1-220
    echo "--- processes created during 3 seconds"
    ps -Ao pid,comm | sort > "$DIAG/ps-a.txt"; sleep 3; ps -Ao pid,comm | sort > "$DIAG/ps-b.txt"
    comm -13 "$DIAG/ps-a.txt" "$DIAG/ps-b.txt" | cut -c1-160 | head -40
    echo "--- vm_stat"; vm_stat
    echo "--- memory_pressure"; bounded 10 memory_pressure -Q 2>&1 | tail -4
  } > "$out" 2>&1
  cat "$out"
  publish_file "Stall capture $n: state" "$out"
  {
    for pat in "GPUExtension|com.apple.WebKit.GPU" "SurfAce.app/SurfAce" "NetworkingExtension|com.apple.WebKit.Networking" "WebContentExtension|com.apple.WebKit.WebContent"; do
      for pid in $(pgrep -f "$pat" | tail -2); do
        local f="$DIAG/sample-$n-$pid.txt"
        bounded 25 sudo -n sample "$pid" 2 1 -mayDie -file "$f" >/dev/null 2>&1 || bounded 25 sample "$pid" 2 1 -mayDie -file "$f" >/dev/null 2>&1
        echo "--- sample pid=$pid ($pat)"
        if [ -s "$f" ]; then awk '/^Call graph:/{p=1} /^Total number in stack/{p=0} p' "$f" | cut -c1-170 | head -60; else echo "(no sample)"; fi
      done
    done
  } > "$out.samples" 2>&1
  cat "$out.samples"
  publish_file "Stall capture $n: samples" "$out.samples"
}

stop_everything() {
  note "stopping xcodebuild and the simulator: $1"
  pkill -9 -x xcodebuild 2>/dev/null
  bounded 60 xcrun simctl shutdown all >/dev/null 2>&1
  pkill -9 -f CoreSimulator 2>/dev/null
  pkill -9 -f launchd_sim 2>/dev/null
}

note "host: $(sysctl -n hw.ncpu) cpus, $(( $(sysctl -n hw.memsize) / 1073741824 )) GiB, $(sw_vers -productVersion) ($(sw_vers -buildVersion)), $(sysctl -n machdep.cpu.brand_string 2>/dev/null)"
system_profiler SPHardwareDataType SPDisplaysDataType 2>/dev/null | grep -E "Model Name|Model Identifier|Chip|Cores|Memory|Chipset|Type:|Vendor|Metal" | sed 's/^ */DIAG    hw /' | tee -a "$HB"
light; top_cpu; publish_heartbeat

( "$@" > "$XLOG" 2>&1; echo $? > "$DIAG/exit" ) &
tail -n +1 -f "$XLOG" 2>/dev/null &
TAILPID=$!

last_count=-1; last_change=$(date +%s); captures=0; stage=0; tick=0
while [ ! -f "$DIAG/exit" ]; do
  sleep 20; tick=$((tick+1))
  now=$(date +%s)
  count=$(grep -c -E "^Test Case .* (started|passed|failed)" "$XLOG" 2>/dev/null); count=${count:-0}
  if [ "$count" != "$last_count" ]; then last_count=$count; last_change=$now; stage=0; fi
  idle=$((now - last_change))
  light
  if [ $((tick % 3)) -eq 0 ]; then top_cpu; fi
  if [ "$count" -gt 0 ] && [ "$captures" -lt 6 ]; then
    if { [ "$stage" -eq 0 ] && [ "$idle" -ge 45 ]; } || { [ "$stage" -eq 1 ] && [ "$idle" -ge 150 ]; } || { [ "$stage" -eq 2 ] && [ "$idle" -ge 330 ]; }; then
      stage=$((stage+1)); captures=$((captures+1))
      deep "$captures" "no test progress for ${idle}s"
    fi
  fi
  publish_heartbeat
  if [ $((now - START)) -ge "$DEADLINE_S" ]; then
    deep 9 "deadline reached"
    stop_everything "deadline ${DEADLINE_S}s"
    sleep 5
    [ -f "$DIAG/exit" ] || echo 124 > "$DIAG/exit"
  fi
done
kill $TAILPID 2>/dev/null
rc=$(cat "$DIAG/exit")
note "test command exit=$rc"
grep -E "^Test Case .* (passed|failed) \(" "$XLOG" | sed -E 's/^Test Case .-\[SurfAceTests\.([^]]+)\]. (passed|failed) \(([0-9.]+) seconds\)\.?/\3 \2 \1/' | sort -rn | head -12 | sed 's/^/DIAG    slow /' | tee -a "$HB"
grep -E "Executed [0-9]+ tests" "$XLOG" | tail -1 | sed 's/^/DIAG   /' | tee -a "$HB"
grep -E "IdleExit|Unresponsive|unresponsive|seconds to launch" "$XLOG" | cut -c1-200 | sed 's/^/DIAG    wk /' | tee -a "$HB"
light; top_cpu; publish_heartbeat
exit "$rc"
