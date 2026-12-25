#!/usr/bin/env bash
set -euo pipefail

mode=${1:?Usage: test.sh nested|routes COMPOSITOR EVIDENCE_DIR | product|product-held CLI ADDRESS EVIDENCE_DIR | detach-recovery CLI ADDRESS EVIDENCE_DIR FAULT_DIR | seatd-restart CLI ADDRESS EVIDENCE_DIR ACCOUNT}
package_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
: "${XDG_RUNTIME_DIR:?Set the job-owned runtime directory before running appliance proof}"
export PYTHONDONTWRITEBYTECODE=1
if [[ $mode == seatd-restart ]]; then
  exec python3 "$package_dir/proof/seatd_restart.py" "$2" "$3" "$4" --account "$5"
fi
fixture=$(mktemp -d "$XDG_RUNTIME_DIR/surf-ace-proof.XXXXXXXX")
trap 'rm -rf -- "$fixture"' EXIT

protocols=${WAYLAND_PROTOCOLS_DIR:-/usr/share/wayland-protocols}
protocol="$protocols/stable/xdg-shell/xdg-shell.xml"
wayland-scanner client-header "$protocol" "$fixture/xdg-shell-client-protocol.h"
wayland-scanner private-code "$protocol" "$fixture/xdg-shell-protocol.c"
cflags=$(pkg-config --cflags wayland-client)
libs=$(pkg-config --libs wayland-client)
read -r -a cflags_array <<< "$cflags"
read -r -a libs_array <<< "$libs"
cc -I "$fixture" "${cflags_array[@]}" \
  "$package_dir/proof/window.c" "$fixture/xdg-shell-protocol.c" \
  "${libs_array[@]}" -o "$fixture/window"

case "$mode" in
  nested)
    python3 "$package_dir/proof/compositor.py" --compositor "$2" --window "$fixture/window" --scratch "$3"
    ;;
  routes)
    python3 "$package_dir/proof/routes.py" --compositor "$2" --window "$fixture/window" --scratch "$3"
    ;;
  product|product-held)
    app_args=()
    if [[ $mode == product-held ]]; then
      app_args+=(--hold-attachment)
    fi
    if [[ -n ${SURF_ACE_PROOF_APP_ID:-} ]]; then
      app_args+=(--app-id "$SURF_ACE_PROOF_APP_ID")
    fi
    python3 "$package_dir/proof/product.py" --cli "$2" --address "$3" --window "$fixture/window" \
      --evidence "$4" "${app_args[@]}"
    ;;
  detach-recovery)
    python3 "$package_dir/proof/detach_recovery.py" "$2" "$3" "$fixture/window" "$4" "$5"
    ;;
  *)
    printf 'Unknown appliance proof mode %s\n' "$mode" >&2
    exit 2
    ;;
esac
