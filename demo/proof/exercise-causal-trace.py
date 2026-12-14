#!/usr/bin/env python3
"""Reorder copies of a verified trace to exercise the causal analyzer."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from analyze import events
from drive import require


def rejected(analyzer, service, paths, evidence, case, expected):
    moved = {
        "late-withdrawal": ("oldInstallation", "oldDisplayWithdrawalLine", "oldDisplayReleaseLine", 0),
        "early-repaint": ("newInstallation", "newDisplayFirstBadgeLine", "newDisplayAssignmentLine", -1),
    }
    installation, source, destination, adjustment = moved[case]
    target = owner_path(paths, evidence[installation])
    with TemporaryDirectory() as scratch:
        copies = []
        for index, path in enumerate(paths):
            lines = path.read_text().splitlines(keepends=True)
            if path == target:
                row = lines.pop(evidence[source] - 1)
                lines.insert(evidence[destination] + adjustment - int(evidence[source] < evidence[destination]), row)
            copy = Path(scratch) / f"display-{index}.jsonl"
            copy.write_text("".join(lines))
            copies.append(copy)
        result = subprocess.run([*analyzer, "--service", service, "--badges", *copies],
                                capture_output=True, text=True)
        require(result.returncode != 0 and expected in result.stderr,
                f"{case}: expected {expected!r}; received {result.stdout or result.stderr}")
        print(result.stderr.strip())


def owner_path(paths, owner):
    for path in paths:
        for _, event in events(path, ("badgeTrace", "wireTrace")):
            if event.get("installationId") == owner:
                return path
    raise ValueError(f"could not find display log for {owner}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--service", required=True, type=Path)
    parser.add_argument("--badges", required=True, type=Path, nargs="+")
    args = parser.parse_args()
    analyzer = [sys.executable, str(Path(__file__).with_name("analyze.py")), "--require-reuse"]
    verified = subprocess.check_output([*analyzer, "--service", args.service, "--badges", *args.badges],
                                       text=True)
    reuse = json.loads(verified)["labelReuses"][0]
    print(verified, end="")
    rejected(analyzer, args.service, args.badges, reuse, "late-withdrawal", "no causal withdrawal")
    rejected(analyzer, args.service, args.badges, reuse, "early-repaint", "no causal assignment")


if __name__ == "__main__":
    main()
