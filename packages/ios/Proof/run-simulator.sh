#!/bin/bash
set -euo pipefail

source_root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
revision=$(git -C "$source_root" rev-parse HEAD)
scratch=$(cd "${1:?Supply an empty scratch directory}" && pwd)
cd "$scratch"
export PROOF_SOURCE_COMMIT="$revision"

for number in 9001 9002; do
    xcodebuild -project "$source_root/packages/ios/SurfAce.xcodeproj" -scheme SurfAce \
        -configuration Debug -destination 'generic/platform=iOS Simulator' -derivedDataPath "$scratch/DerivedData" \
        ARCHS=arm64 CODE_SIGNING_ALLOWED=NO CURRENT_PROJECT_VERSION="$number" SURF_ACE_SOURCE_COMMIT="$revision" build
    cp -R DerivedData/Build/Products/Debug-iphonesimulator/SurfAce.app "SurfAce-$number.app"
    plutil -extract CFBundleVersion raw "SurfAce-$number.app/Info.plist"
done

device=$(xcrun simctl create "Surf Ace outbound proof" "${SIMULATOR_MODEL:-iPad (A16)}" "${SIMULATOR_RUNTIME:-com.apple.CoreSimulator.SimRuntime.iOS-27-0}")
if [[ -n ${MAC_TEST_SIMULATOR_REGISTRY:-} ]]; then
    printf '%s\n' "$device" >> "$MAC_TEST_SIMULATOR_REGISTRY"
else
    trap 'xcrun simctl shutdown "$device" >/dev/null 2>&1 || true; xcrun simctl delete "$device"' EXIT
fi
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b
cp "$source_root/packages/ios/Proof/outbound-simulator.mjs" .
npm install --no-audit --no-fund --cache "$scratch/npm-cache" ws@8.18.3
node outbound-simulator.mjs "$device" "$scratch/SurfAce-9001.app" "$scratch/SurfAce-9002.app" | tee proof-events.jsonl
