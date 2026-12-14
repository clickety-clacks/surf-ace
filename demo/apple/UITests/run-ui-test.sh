#!/bin/bash
set -euo pipefail

test_run=${1:?Pass the .xctestrun file from build-for-testing}
simulator=${2:?Pass the test iPad Simulator UUID}
case ${3:-} in
    select)
        window=${4:?Pass the window token shown in the Windows menu}
        method=testSelectWindow
        ;;
    join)
        window=
        method=testJoinDifferentFleet
        ;;
    *)
        printf 'Usage: %s XCTESTRUN SIMULATOR select WINDOW_TOKEN | join\n' "$0" >&2
        exit 2
        ;;
esac

# The copy must stay beside the original so XCTest can resolve __TESTROOT__.
products=$(cd "$(dirname "$test_run")" && pwd)
derived_data=$(cd "$products/../.." && pwd)
temporary=$(mktemp "$products/window-test.XXXXXX")
configured="$temporary.xctestrun"
results=$(mktemp -d "$products/window-test-results.XXXXXX")
mv "$temporary" "$configured"
trap 'rm -f "$configured"' EXIT
python3 - "$test_run" "$configured" "$window" <<'PY'
import plistlib
import sys

source, destination, window = sys.argv[1:]
with open(source, "rb") as file:
    run = plistlib.load(file)
if "TestConfigurations" in run:
    targets = [target for config in run["TestConfigurations"] for target in config["TestTargets"]]
    target = next(target for target in targets if target["BlueprintName"] == "SurfAceDemoUITests")
else:
    target = run["SurfAceDemoUITests"]
target.setdefault("EnvironmentVariables", {})["SURF_ACE_TEST_WINDOW"] = window
with open(destination, "wb") as file:
    plistlib.dump(run, file)
PY

xcodebuild test-without-building -xctestrun "$configured" \
    -destination "platform=iOS Simulator,id=$simulator" \
    -derivedDataPath "$derived_data" \
    -parallel-testing-enabled NO \
    -resultBundlePath "$results/Run.xcresult" \
    -only-testing:"SurfAceDemoUITests/DisplayUITests/$method"
