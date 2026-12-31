#!/usr/bin/env python3
"""Create clean public publication evidence; keep the full reader report private."""
import argparse
import json
from pathlib import Path
import re
import sys

from customer_boundary import digest

FIELDS = ('check', 'digest_kind', 'package_sha256', 'source_commit', 'inventory_sha256',
          'candidate_identity', 'blankness_passed', 'files_read', 'clean', 'errors', 'findings')


def projection(report, inventory, inventory_sha256):
    """Select only public proof fields without repairing any failed reader state."""
    if (report['check'] != 'B' or report['digest_kind'] != 'candidate' or
            report['clean'] is not True or report['blankness_passed'] is not True or
            report['errors'] != [] or not isinstance(report['findings'], list) or
            report['inventory_sha256'] != inventory_sha256 or
            report['package_sha256'] != inventory['package_sha256'] or
            report['source_commit'] != inventory['source_commit'] or
            report['candidate_identity'] != inventory['candidate_identity'] or
            not isinstance(report['files_read'], list) or
            set(report['files_read']) != set(inventory['texts']) or
            len(report['files_read']) != len(inventory['texts'])):
        raise ValueError('Publication evidence is not clean or does not match inventory')
    if (not all(re.fullmatch('[a-f0-9]{64}', report[k]) for k in ('package_sha256', 'inventory_sha256')) or
            not re.fullmatch('[a-f0-9]{40}', report['source_commit'])):
        raise ValueError('Unexpected public binding fields')
    identity = report['candidate_identity']
    expected = {'source', 'tooling', 'version', 'run_id', 'run_attempt', 'manifest_sha256', 'release_notes_sha256'}
    if set(identity) != expected:
        raise ValueError('Unexpected candidate identity fields')
    for kind, prefix in (('source', 'surf-ace-v'), ('tooling', 'surf-ace-release-tooling-v')):
        item = identity[kind]
        if (set(item) != {'commit', 'tag'} or not re.fullmatch('[a-f0-9]{40}', item['commit']) or
                not re.fullmatch(re.escape(prefix) + r'\d+\.\d+\.\d+(?:-rc[1-9][0-9]*)?-r[1-9][0-9]*', item['tag'])):
            raise ValueError('Unexpected public source/tooling identity')
    for field in ('manifest_sha256', 'release_notes_sha256'):
        if not re.fullmatch('[a-f0-9]{64}', identity[field]):
            raise ValueError('Unexpected public digest')
    if (not re.fullmatch(r'\d+\.\d+\.\d+(?:-rc[1-9][0-9]*)?', identity['version']) or
            not all(re.fullmatch('[0-9]+', identity[k]) for k in ('run_id', 'run_attempt'))):
        raise ValueError('Unexpected public version/run identity')
    findings = []
    for finding in report['findings']:
        name, passage = finding['file'], finding['quote']
        if (finding.get('quote_exact') is not True or not isinstance(passage, str) or not passage or
                name not in inventory['texts'] or passage not in inventory['texts'][name]):
            raise ValueError('Finding does not identify an exact customer passage')
        # Explanation, approver metadata and call diagnostics may be private.
        # The verifier checks the same file/quote against its immutable allowlist.
        findings.append(dict(file=name, quote=passage, quote_exact=True))
    value = {key: report[key] for key in FIELDS}
    value['findings'] = findings
    return value


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--report', required=True, type=Path)
    p.add_argument('--inventory', required=True, type=Path)
    p.add_argument('--output', required=True, type=Path)
    a = p.parse_args()
    try:
        value = projection(json.loads(a.report.read_text()), json.loads(a.inventory.read_text()), digest(a.inventory))
        a.output.write_text(json.dumps(value, separators=(',', ':')) + '\n')
        return 0
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        print('Cannot create a clean publication projection; inspect the full report privately.', file=sys.stderr)
        return 1

if __name__ == '__main__':
    sys.exit(main())
