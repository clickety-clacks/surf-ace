#!/usr/bin/env python3
"""Bind frozen customer notes and retained smoke evidence before final A and B."""
import argparse
import json
from pathlib import Path
from customer_boundary import digest


def finalize(evidence):
    path = evidence / 'inventory.json'
    inventory = json.loads(path.read_text())
    notes = evidence / 'release-notes.md'
    inventory['texts']['release/release-notes.md'] = notes.read_text()
    inventory['candidate_identity']['release_notes_sha256'] = digest(notes)
    inventory['retained_evidence'] = {p.relative_to(evidence).as_posix(): digest(p)
        for p in sorted((evidence / 'smoke-receipts').glob('*smoke-receipt.json'))}
    path.write_text(json.dumps(inventory, indent=2) + '\n')

if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('evidence', type=Path)
    finalize(p.parse_args().evidence)
