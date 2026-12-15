#!/bin/sh
set -eu

revision=${CI_COMMIT:-${SURF_ACE_SOURCE_COMMIT:-}}
if [ -z "$revision" ]; then
    revision=$(git -C "$PROJECT_DIR" rev-parse HEAD 2>/dev/null || true)
fi

resources="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH"
mkdir -p "$resources"
printf '%s\n' "$revision" > "$resources/surf-ace-source-revision.txt"
