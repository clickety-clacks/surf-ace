"""Inventory exact assembled Surf Ace candidate bytes; no checkout text substitutes."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import struct
import tarfile
import zipfile


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def finish(report, allowlist, output):
    entries = json.loads(Path(allowlist).read_text())['entries']
    for entry in entries:
        if not all(entry.get(k) for k in ('file', 'quote', 'reason', 'approved_by')):
            raise ValueError('Exact approvals require file, quote, reason, approved_by')
    for finding in report['findings']:
        approval = next((e for e in entries if e['file'] == finding['file'] and e['quote'] == finding['quote']), None)
        finding['allowlisted'] = approval is not None and finding.get('quote_exact', True)
        if finding['allowlisted']:
            finding['approval'] = approval
    report['clean'] = not report.get('errors') and not any(not f['allowlisted'] for f in report['findings'])
    Path(output).parent.mkdir(parents=True, exist_ok=True)
    Path(output).write_text(json.dumps(report, indent=2) + '\n')
    print(f"Check {report['check']}: {'clean' if report['clean'] else 'blocked'}: {output}")
    return 0 if report['clean'] else 1


def asar_files(data):
    # Electron ASAR: size pickle, header pickle (length-prefixed JSON), data.
    size = struct.unpack_from('<I', data, 4)[0]
    length = struct.unpack_from('<I', data, 12)[0]
    header = json.loads(data[16:16 + length])
    def walk(files, parent=''):
        for name, entry in sorted(files.items()):
            path = parent + name
            if 'files' in entry:
                yield from walk(entry['files'], path + '/')
            elif not entry.get('unpacked') and 'offset' in entry:
                start = 8 + size + int(entry['offset'])
                yield path, data[start:start + entry['size']]
    yield from walk(header['files'])


def inventory(root, readme, helps, run_id, attempt):
    manifests = list(root.glob('surf-ace-v*-manifest.json'))
    if len(manifests) != 1:
        raise ValueError('Exactly one final release manifest required')
    manifest = json.loads(manifests[0].read_text())
    identity = dict(source=manifest['source'], tooling=manifest['tooling'], version=manifest['version'],
                    run_id=str(run_id), run_attempt=str(attempt), manifest_sha256=digest(manifests[0]))
    report = dict(schema=1, package_file=manifests[0].name, package_sha256=digest(manifests[0]),
                  source_commit=manifest['source']['commit'], candidate_identity=identity,
                  files=[], texts={'README.md': readme.read_text()}, skipped_files=[], release_files={})
    def add(name, data):
        report['files'].append(dict(file=name, sha256=hashlib.sha256(data).hexdigest()))
        if name.endswith('.asar'):
            for path, content in asar_files(data):
                add(name + '!/' + path, content)
            return
        reason = None
        if ('/node_modules/' in name and '/node_modules/@surf-ace/' not in name) or '/Frameworks/' in name or 'LICENSE' in name or 'THIRD_PARTY' in name:
            reason = 'Third-party dependency or license notice'
        else:
            try:
                content = data.decode('utf-8')
                if '\0' in content:
                    reason = 'Binary (NUL bytes); CLI help inventoried separately'
                else:
                    report['texts'][name] = content
            except UnicodeError:
                reason = 'Binary; CLI help inventoried separately'
        if reason:
            report['skipped_files'].append(dict(file=name, reason=reason))
    for asset in manifest['assets']:
        path = root / asset['name']
        if path.name != asset['name'] or digest(path) != asset['sha256'] or path.stat().st_size != asset['sizeBytes']:
            raise ValueError('Asset differs from final manifest: ' + asset['name'])
        report['release_files'][path.name] = digest(path)
        if path.name.endswith('.tar.gz'):
            with tarfile.open(path) as archive:
                for member in archive:
                    if member.isfile():
                        add(path.name + '!/' + member.name, archive.extractfile(member).read())
        elif path.suffix == '.zip':
            with zipfile.ZipFile(path) as archive:
                for name in sorted(archive.namelist()):
                    if not name.endswith('/'):
                        add(path.name + '!/' + name, archive.read(name))
        else:
            add(path.name, path.read_bytes())
    add(manifests[0].name, manifests[0].read_bytes())
    add('SHA256SUMS', (root / 'SHA256SUMS').read_bytes())
    for path in sorted(helps.rglob('cli-help.json')):
        value = json.loads(path.read_text())['result']
        if value['global']['version'] != manifest['version']:
            raise ValueError('Packaged help version differs')
        add('cli-help/' + path.parent.name + '.json', path.read_bytes())
    for platform in ('linux', 'macos'):
        if any(a['name'].startswith('surf-ace-cli-' + platform + '-') for a in manifest['assets']):
            if not any(n.startswith('cli-help/tightbeam-cli-help-' + platform + '-') for n in report['texts']):
                raise ValueError('No packaged CLI help captured for ' + platform)
    if not any(n.startswith('cli-help/') for n in report['texts']):
        raise ValueError('No native packaged CLI help captured')
    return report


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--payload', required=True, type=Path)
    p.add_argument('--readme', required=True, type=Path)
    p.add_argument('--helps', required=True, type=Path)
    p.add_argument('--run-id', required=True)
    p.add_argument('--attempt', required=True)
    p.add_argument('--output', required=True, type=Path)
    a = p.parse_args()
    try:
        value = inventory(a.payload, a.readme, a.helps, a.run_id, a.attempt)
    except (OSError, ValueError, KeyError, TypeError, struct.error) as error:
        a.output.write_text(json.dumps(dict(errors=[str(error)]), indent=2) + '\n')
        raise
    a.output.write_text(json.dumps(value, indent=2) + '\n')

if __name__ == '__main__':
    main()
