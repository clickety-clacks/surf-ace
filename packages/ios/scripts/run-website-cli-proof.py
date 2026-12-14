#!/usr/bin/env python3
"""Run the documented website command against an isolated native iPad pane."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--device", required=True, help="Dedicated iPad simulator UUID")
parser.add_argument("--cli", required=True, help="Built Rust Surf Ace CLI")
parser.add_argument("--output", required=True, help="New evidence directory")
args = parser.parse_args()
source = Path(__file__).resolve().parents[3]
output = Path(args.output).resolve()
output.mkdir(parents=True, exist_ok=False)
cli = str(Path(args.cli).resolve())
workers = []
reports = []

def drive(ready):
    completion = Path(ready["completionPath"])
    completion.with_suffix(".json.claimed").write_text("actual Rust CLI")
    report = {"ok": False}
    try:
        # Use the published help example itself so the documented shape is tested.
        help_result = json.loads(subprocess.check_output([cli, "help", "target-apply"], text=True))
        payload = help_result["result"]["command"]["examples"][0]["input"]
        skill = (source / "integrations/tightbeam/skills/surf-ace/SKILL.md").read_text()
        skill_example = next(json.loads(line.strip().strip("'")) for line in skill.splitlines()
                             if line.strip().startswith("'{") and '"targetKind":"browser_url"' in line)
        assert skill_example == payload, "Portable skill and CLI example must describe the same request"
        payload.update(surfaceId=ready["surfaceId"], paneId=ready["paneId"],
                       requestId=str(uuid.uuid4()), targetId=str(uuid.uuid4()))
        payload["targetPayload"]["url"] = ready["url"]
        with tempfile.TemporaryDirectory(prefix="surf-website-controller-") as state:
            command = [cli, "--state-root", state, "--endpoint", ready["endpoint"],
                       "--product-label", "Website CLI proof", "target-apply",
                       "--input-json", json.dumps(payload)]
            result = subprocess.run(command, capture_output=True, text=True, timeout=30)
            response = json.loads(result.stdout)
            report.update(request=payload, response=response, stderr=result.stderr)
            assert result.returncode == 0, response
            assert response["result"]["payload"]["status"] == "intent_committed", response
            report["ok"] = True
    except Exception as error:
        report["error"] = repr(error)
    reports.append(report)
    completion.write_text(json.dumps(report))
    (output / "cli-result.json").write_text(json.dumps(report, indent=2))

command = ["xcodebuild", "-project", "packages/ios/SurfAce.xcodeproj",
           "-scheme", "SurfAce", "-configuration", "Debug", "-sdk", "iphonesimulator",
           "-destination", "platform=iOS Simulator,id=" + args.device,
           "-derivedDataPath", str(output / "DerivedData"),
           "-resultBundlePath", str(output / "WebsiteProof.xcresult"),
           "-parallel-testing-enabled", "NO",
           "-only-testing:SurfAceTests/SurfAceFrameAncestorsRenderingTests",
           "CODE_SIGNING_ALLOWED=NO", "test"]
environment = dict(os.environ, TEST_RUNNER_SURF_ACE_WEBSITE_CLI_PROOF="1")
process = subprocess.Popen(command, cwd=source, env=environment, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, text=True)
visible = False
with (output / "test.log").open("w") as log:
    for line in process.stdout:
        log.write(line); log.flush()
        if "WEBSITE_CLI_READY " in line:
            ready = json.loads(line.split("WEBSITE_CLI_READY ", 1)[1])
            worker = threading.Thread(target=drive, args=(ready,))
            workers.append(worker); worker.start()
        if "WEBSITE_CLI_VISIBLE passed=true" in line:
            visible = True
for worker in workers:
    worker.join()
code = process.wait()
passed = code == 0 and visible and len(reports) == 1 and reports[0]["ok"]
print(json.dumps({"passed": passed, "output": str(output)}))
raise SystemExit(0 if passed else 1)
