#!/usr/bin/env python3
"""Publish only the assembled candidate checked by A and read cleanly by B."""
import argparse
import json
from pathlib import Path
import sys
import urllib.request

from customer_boundary import digest
from publication_projection import projection


def verify(root, evidence, reading, run_id, commit, tooling, allowlist):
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
    for report, kind in ((check_a, 'A'), (reading, 'B')):
        if (report.get('check') != kind or report.get('clean') is not True or report.get('errors') or
                report.get('inventory_sha256') != digest(inventory_path) or
                report.get('candidate_identity') != identity or
                report.get('package_sha256') != digest(manifest) or
                report.get('source_commit') != commit or
                set(report.get('files_read', [])) != set(inventory['texts']) or
                len(report['files_read']) != len(inventory['texts'])):
            raise ValueError('Check ' + kind + ' is missing, blocked, stale or incomplete')
        for finding in report['findings']:
            if finding.get('quote_exact') is False or not any(
                    e.get('file') == finding['file'] and e.get('quote') == finding['quote'] and
                    e.get('approved_by') and e.get('reason') for e in entries):
                raise ValueError('Open finding in Check ' + kind)
    if reading.get('blankness_passed') is not True or reading.get('digest_kind') != 'candidate':
        raise ValueError('Reader blankness or candidate identity missing')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ('payload', 'evidence', 'allowlist', 'output'):
        p.add_argument('--' + name, required=True, type=Path)
    p.add_argument('--event-path', type=Path)
    p.add_argument('--report-json', default='')
    p.add_argument('--report-url', default='')
    for name in ('run-id', 'source-commit', 'tooling-commit'):
        p.add_argument('--' + name, required=True)
    a = p.parse_args()
    result = dict(clean=False, errors=[])
    try:
        report_json, report_url = a.report_json, a.report_url
        if a.event_path:
            if report_json or report_url:
                raise ValueError('Ambiguous report sources')
            inputs = json.loads(a.event_path.read_text())['inputs']
            report_json = inputs.get('customer_reader_report_json', '')
            report_url = inputs.get('customer_reader_report_url', '')
        if not isinstance(report_json, str) or not isinstance(report_url, str) or bool(report_json) == bool(report_url):
            raise ValueError('Provide exactly one Check B report')
        if report_json:
            raw = report_json
        else:
            with urllib.request.urlopen(report_url, timeout=60) as response:
                raw = response.read()
        inventory_path = a.evidence / 'inventory.json'
        reading = projection(json.loads(raw), json.loads(inventory_path.read_text()), digest(inventory_path))
        verify(a.payload, a.evidence, reading, a.run_id, a.source_commit, a.tooling_commit, a.allowlist)
        # Public Actions evidence contains only the accepted publication proof.
        result['reader_report'] = reading
        result['clean'] = True
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # Never serialize raw input, private paths, access URLs or provider errors.
        result['errors'].append('Check B publication evidence refused; inspect full evidence privately.')
    a.output.write_text(json.dumps(result, indent=2) + '\n')
    return 0 if result['clean'] else 1

if __name__ == '__main__':
    sys.exit(main())
