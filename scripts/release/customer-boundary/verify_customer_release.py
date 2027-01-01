#!/usr/bin/env python3
"""Publish only the exact qualified candidate and frozen text checked by A."""
import argparse
import json
from pathlib import Path
import sys

from customer_boundary import digest


def verify(root, evidence, run_id, commit, tooling, allowlist):
    inventory_path = evidence / 'inventory.json'
    inventory = json.loads(inventory_path.read_text())
    check_a = json.loads((evidence / 'check-a.json').read_text())
    identity = inventory['candidate_identity']
    manifest = root / inventory['package_file']
    value = json.loads(manifest.read_text())
    if (identity['run_id'] != str(run_id) or identity['source']['commit'] != commit or
            identity['tooling']['commit'] != tooling or digest(manifest) != identity['manifest_sha256'] or
            value['source'] != identity['source'] or value['tooling'] != identity['tooling']):
        raise ValueError('Candidate identity differs from qualified source/tooling/run/manifest')
    if inventory['release_files'] != {a['name']: a['sha256'] for a in value['assets']}:
        raise ValueError('Inventory does not cover manifest assets exactly')
    for asset in value['assets']:
        name = asset['name']
        if Path(name).name != name or digest(root / name) != asset['sha256'] or (root / name).stat().st_size != asset['sizeBytes']:
            raise ValueError('Candidate bytes differ: ' + name)
    for name in (inventory['package_file'], 'SHA256SUMS'):
        if inventory['texts'][name] != (root / name).read_text():
            raise ValueError('Release text differs: ' + name)
    notes = evidence / 'release-notes.md'
    if (notes.read_text() != inventory['texts'].get('release/release-notes.md') or
            digest(notes) != identity.get('release_notes_sha256')):
        raise ValueError('Frozen release notes are missing or differ from the checked inventory')
    for name, checksum in inventory.get('retained_evidence', {}).items():
        if digest(evidence / name) != checksum:
            raise ValueError('Retained smoke evidence differs: ' + name)
    entries = json.loads(allowlist.read_text())['entries']
    if (check_a.get('check') != 'A' or check_a.get('clean') is not True or check_a.get('errors') or
            check_a.get('inventory_sha256') != digest(inventory_path) or
            check_a.get('candidate_identity') != identity or
            check_a.get('package_sha256') != digest(manifest) or
            check_a.get('source_commit') != commit or
            set(check_a.get('files_read', [])) != set(inventory['texts']) or
            len(check_a['files_read']) != len(inventory['texts'])):
        raise ValueError('Check A is missing, blocked, stale or incomplete')
    for finding in check_a['findings']:
        if finding.get('quote_exact') is False or not any(
                e.get('file') == finding['file'] and e.get('quote') == finding['quote'] and
                e.get('approved_by') and e.get('reason') for e in entries):
            raise ValueError('Open finding in Check A')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ('payload', 'evidence', 'allowlist', 'output'):
        p.add_argument('--' + name, required=True, type=Path)
    for name in ('run-id', 'source-commit', 'tooling-commit'):
        p.add_argument('--' + name, required=True)
    a = p.parse_args()
    result = dict(clean=False, errors=[])
    try:
        verify(a.payload, a.evidence, a.run_id, a.source_commit, a.tooling_commit, a.allowlist)
        result['clean'] = True
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # Never serialize private evidence paths or errors.
        result['errors'].append('Check A publication evidence refused; inspect full evidence privately.')
    a.output.write_text(json.dumps(result, indent=2) + '\n')
    return 0 if result['clean'] else 1

if __name__ == '__main__':
    sys.exit(main())
