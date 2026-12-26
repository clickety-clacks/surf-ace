#!/usr/bin/env bash
# Run in the runner's disposable Linux container/network, as a non-root user.
set -euo pipefail

target=${1:?Usage: linux.sh fleet|cli|appliance EVIDENCE_DIR}
evidence=$(realpath -m -- "${2:?Supply a job-owned evidence directory}")
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
mkdir -p "$evidence"
scratch=$(mktemp -d)
cleanup() {
  result=$?
  trap - EXIT
  # Keep the service trace and SQL logs, not the disposable database clusters.
  if [[ $target == fleet ]]; then
    find "$scratch" -type f \( -name '*.log' -o -name exercise.out -o -name exercise.trace \) \
      -exec cp -- '{}' "$evidence/" \;
  fi
  if (( result != 0 )); then
    # Surface the failure even when a CI artifact transport fails separately.
    if [[ $target == fleet && -f $evidence/exercise.trace ]]; then
      tail -n 100 "$evidence/exercise.trace" >&2
    elif [[ $target == appliance ]]; then
      find "$evidence" -type f \( -name compositor.log -o -name failure-status.json \) \
        -exec tail -n 100 -- '{}' \; >&2
    fi
  fi
  rm -rf -- "$scratch"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export TMPDIR="$scratch"
export XDG_RUNTIME_DIR="$scratch/runtime"
mkdir -m 700 "$XDG_RUNTIME_DIR"
unset SURF_ACE_URL SURF_ACE_COMPOSITOR_SOCKET WAYLAND_DISPLAY DISPLAY
cd "$repo"

case "$target" in
  fleet)
    export PATH="$(pg_config --bindir):$PATH"
    # initdb creates the current OS user's role. Node pg otherwise depends on
    # USER, which Docker's USER instruction does not populate.
    export PGUSER="$(id -un)"
    export SURF_ACE_BUILD_VERSION=0.0.0-e2e
    export SURF_ACE_BUILD_COMMIT="$(git rev-parse HEAD)"
    pnpm --filter @surf-ace/protocol build
    pnpm --filter @surf-ace/allocator build
    # DESIGN §3: real service allocation, durable receipts, restart/recovery,
    # transfer integrity and annotation delivery against fresh PostgreSQL stores.
    EXERCISE_SCRATCH="$scratch" bash packages/allocator/exercise-postgres.sh
    ;;
  cli)
    cargo build --locked --manifest-path packages/cli/Cargo.toml
    # Real executable, public JSON commands and binary transport, scripted peer.
    # This does not claim rendered pixels: the desktop journey covers those.
    python3 packages/cli/exercise/websocket.py \
      "${CARGO_TARGET_DIR:-$repo/packages/cli/target}/debug/surf-ace"
    ;;
  appliance)
    # Build the pinned, patched product compositor, then observe real composed
    # pixels, native input, route disposal and recovery on an owned X11 display.
    bash packages/appliance/build.sh v0.0.0-e2e "$scratch/package"
    mkdir "$scratch/unpacked"
    tar -xzf "$scratch/package/surf-ace-compositor-v0.0.0-e2e-x86_64-unknown-linux-gnu.tar.gz" \
      -C "$scratch/unpacked"
    compositor=$(find "$scratch/unpacked" -type f -name surf-ace-compositor -print -quit)
    test -n "$compositor"
    cp "$scratch/package/surf-ace-compositor-provenance.json" "$evidence/"
    export LIBGL_ALWAYS_SOFTWARE=1
    xvfb-run -a -s '-screen 0 1280x960x24 +extension GLX +extension XTEST' \
      bash packages/appliance/test.sh nested "$compositor" "$evidence/nested"
    xvfb-run -a -s '-screen 0 1280x960x24 +extension GLX +extension XTEST' \
      bash packages/appliance/test.sh routes "$compositor" "$evidence/routes"
    ;;
  *) printf 'Unknown Linux journey: %s\n' "$target" >&2; exit 2 ;;
esac
