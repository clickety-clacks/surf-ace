#!/usr/bin/env python3
"""Run mounted Apple client journeys on a disposable, job-owned simulator."""

import argparse
import json
import os
from pathlib import Path
import platform
import signal
import subprocess
import tempfile
import uuid


ROOT = Path(__file__).resolve().parents[2]
JOURNEYS = [
    "testOutboundShowReachesMountedVisiblePixels",
    "testSevenPaneInventoryAndTargetedMutationPreserveOtherPanesAndReceipt",
    "testDistinctControllerReceiptsAndStaleTargetDoNotChangeAnotherPane",
]


def capture(*args):
    return subprocess.check_output(args, text=True).strip()


def select_device(inventory, target):
    """Pick an installed runtime satisfying the app's declared OS 27 floor."""
    runtime_family = "xrOS" if target == "visionos" else "iOS"
    device_family = {"iphone": "iPhone", "ipad": "iPad", "visionos": "Apple Vision"}[target]
    runtimes = sorted(
        (r for r in inventory["runtimes"] if r.get("isAvailable")
         and f".{runtime_family}-" in r["identifier"]
         and int(r["version"].split(".")[0]) >= 27),
        key=lambda r: tuple(int(v) for v in r["version"].split(".")), reverse=True,
    )
    for runtime in runtimes:
        supported = {d["identifier"] for d in runtime.get("supportedDeviceTypes", [])}
        for device in reversed(inventory["devicetypes"]):
            if device["name"].startswith(device_family) and (
                not supported or device["identifier"] in supported
            ):
                return device["identifier"], runtime["identifier"]
    raise RuntimeError(f"Install an OS 27 or newer {target} simulator runtime and device type")


def run_logged(command, logfile):
    with logfile.open("w") as log:
        child = subprocess.Popen(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
                                 start_new_session=True)
        try:
            code = child.wait()
            if code:
                raise RuntimeError(f"xcodebuild failed ({code}); see {logfile}")
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()


def interrupted(signum, _frame):
    raise InterruptedError(f"Apple journey interrupted by signal {signum}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=["iphone", "ipad", "visionos"])
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--full-suite", action="store_true",
                        help="Run the complete canonical test plan (used for iPad coverage)")
    args = parser.parse_args()
    evidence = args.evidence.resolve()
    evidence.mkdir(parents=True, exist_ok=True)
    receipt = {"platform": args.platform, "status": "failed", "journeys": JOURNEYS,
               "fullSuite": args.full_suite,
               "behavior": "Fleet show paints mounted WebKit; targeted split/content and replay preserve sibling panes"}
    simulator = None
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        if platform.system() != "Darwin":
            raise RuntimeError("Apple journeys require a leased macOS runner with Xcode and OS 27 simulators")
        receipt["revision"] = capture("git", "-C", str(ROOT), "rev-parse", "HEAD")
        receipt["xcode"] = capture("xcodebuild", "-version")
        inventory = json.loads(capture("xcrun", "simctl", "list", "--json"))
        device, runtime = select_device(inventory, args.platform)
        receipt.update(deviceType=device, runtime=runtime)
        registry = Path(os.environ["MAC_TEST_SIMULATOR_REGISTRY"])
        simulator = capture("xcrun", "simctl", "create", f"Surf Ace journey {uuid.uuid4()}", device, runtime)
        with registry.open("a") as registered:
            registered.write(simulator + "\n")
            registered.flush()
            os.fsync(registered.fileno())
        destination = "visionOS Simulator" if args.platform == "visionos" else "iOS Simulator"
        # The committed project includes UI targets absent from project.yml; do not regenerate it.
        with tempfile.TemporaryDirectory(prefix="surf-ace-apple-") as scratch:
            command = ["xcodebuild", "test", "-project", "packages/ios/SurfAce.xcodeproj",
                       "-scheme", "SurfAce", "-testPlan", "SurfAceUnitTests",
                       "-configuration", "Release" if args.full_suite else "Debug",
                       "ENABLE_TESTABILITY=YES", "-derivedDataPath", scratch,
                       "-parallel-testing-enabled", "NO", "CODE_SIGNING_ALLOWED=NO",
                       "-destination", f"platform={destination},id={simulator}",
                       "-resultBundlePath", str(evidence / "journeys.xcresult")]
            if not args.full_suite:
                command.extend(f"-only-testing:SurfAceTests/SurfAceLocklessWebSocketIntegrationTests/{j}" for j in JOURNEYS)
            run_logged(command, evidence / "xcodebuild.log")
            summary_text = capture("xcrun", "xcresulttool", "get", "test-results", "summary",
                                   "--path", str(evidence / "journeys.xcresult"))
            (evidence / "test-summary.json").write_text(summary_text + "\n")
            summary = json.loads(summary_text)
            passed = summary.get("passedTests", 0)
            expected_count = passed >= len(JOURNEYS) if args.full_suite else passed == len(JOURNEYS)
            if not expected_count or summary.get("failedTests") != 0:
                raise RuntimeError("Result bundle does not show the requested test run passing")
        receipt["status"] = "passed"
    except Exception as error:
        receipt["error"] = str(error)
        raise
    finally:
        if simulator:
            # Only the ID created above is shut down or deleted. No booted/live device is reused.
            subprocess.run(["xcrun", "simctl", "shutdown", simulator], capture_output=True)
            cleanup = subprocess.run(["xcrun", "simctl", "delete", simulator], capture_output=True, text=True)
            receipt["simulatorDeleted"] = cleanup.returncode == 0
            if cleanup.returncode:
                receipt["cleanupError"] = cleanup.stderr.strip()
                receipt["status"] = "failed"
        (evidence / "apple-result.json").write_text(json.dumps(receipt, indent=2) + "\n")
    if receipt["status"] != "passed":
        raise RuntimeError("Apple journey cleanup failed; see apple-result.json")


if __name__ == "__main__":
    main()
