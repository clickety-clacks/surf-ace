#!/usr/bin/env bash
set -euo pipefail

version=${1:?Usage: build.sh vVERSION OUTPUT_DIR}
output_dir=$(realpath -m -- "${2:?Usage: build.sh vVERSION OUTPUT_DIR}")
package_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$package_dir/upstream.env"

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
source_dir="$scratch/upstream"

git init -q "$source_dir"
git -C "$source_dir" fetch --quiet --depth=1 "$UPSTREAM_REPOSITORY" "$UPSTREAM_REVISION"
git -C "$source_dir" checkout --quiet --detach "$UPSTREAM_REVISION"
git -C "$source_dir" apply --index "$package_dir/compositor.patch"

# Resolve build inputs from the patched tree. A per-build target directory
# keeps an existing Cargo build from supplying the archived binary.
export CARGO_TARGET_DIR="$scratch/target"
bash "$source_dir/scripts/package-release.sh" "$version" "$output_dir" "$source_dir"

target=x86_64-unknown-linux-gnu
archive="surf-ace-compositor-$version-$target.tar.gz"
hash() { sha256sum -- "$1" | cut -d ' ' -f 1; }

jq -n \
  --arg surfAceCommit "$(git -C "$package_dir" rev-parse HEAD)" \
  --arg upstreamRepository "$UPSTREAM_REPOSITORY" \
  --arg upstreamRevision "$UPSTREAM_REVISION" \
  --arg patchSha256 "$(hash "$package_dir/compositor.patch")" \
  --arg cargoLockSha256 "$(hash "$source_dir/Cargo.lock")" \
  --arg compiler "$(cd "$source_dir" && rustc --version)" \
  --arg target "$target" \
  --arg archive "$archive" \
  --arg archiveSha256 "$(hash "$output_dir/$archive")" \
  --arg binarySha256 "$(hash "$CARGO_TARGET_DIR/$target/release/surf-ace-compositor")" \
  '{surfAceCommit:$surfAceCommit,upstreamRepository:$upstreamRepository,
    upstreamRevision:$upstreamRevision,patchSha256:$patchSha256,
    cargoLockSha256:$cargoLockSha256,compiler:$compiler,target:$target,
    archive:$archive,archiveSha256:$archiveSha256,binarySha256:$binarySha256}' \
  > "$output_dir/surf-ace-compositor-provenance.json"
