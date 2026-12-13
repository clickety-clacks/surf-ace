#!/bin/sh
set -eu

# DESIGN §3.1.3: a client's direct endpoint must not come from another client.
# Debug bundles and process-level development overrides remain supported.
[ "${CONFIGURATION:-}" = Release ] || exit 0
plist="${TARGET_BUILD_DIR:?}/${INFOPLIST_PATH:?}"
endpoint=$(/usr/libexec/PlistBuddy -c 'Print :SurfAceDirectEndpoint' "$plist")
if [ -n "$endpoint" ]; then
  printf '%s\n' 'error: Release app must not bundle a configured direct endpoint; set SURF_ACE_DIRECT_ENDPOINT=.' >&2
  exit 1
fi
