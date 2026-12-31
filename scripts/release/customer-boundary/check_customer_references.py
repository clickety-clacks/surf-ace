#!/usr/bin/env python3
"""Check A: resolve references in digest-bound native customer inventories."""
import argparse
import ipaddress
import json
from pathlib import Path
import re
import shlex
import posixpath
import urllib.request
from urllib.parse import urlsplit

from customer_boundary import digest, finish
from public_reference import proof, resolve

RECORD = re.compile(r'\b(?:wi|asg|att|art|dr|s)_[0-9a-f]{8}(?:-[0-9a-f-]{27,})?\b')
FLAGS = re.compile(r'(?<![\w-])--[a-z][a-z0-9-]*')
URL = re.compile(r'''https?://(?:<[^>\s]+>|[^\s<>`"'\)\]])+''')
PATH = re.compile(r'`((?:~/|/|\./|\.\./|skills/|docs/)[^`\n]+)`')
LINK = re.compile(r'\[[^\]]*\]\(([^\s)]+)\)')
NAME = re.compile(r'\b(skill|role|rule)\s+[`"]([a-z][\w.:-]*)[`"]')


def placeholder(value):
    return bool(re.search(r'<[^>]*>|\$[\w{]|\{[^}]+\}', value))


def check(inventory):
    report = {key: inventory[key] for key in ('package_file', 'package_sha256', 'source_commit')}
    report['candidate_identity'] = inventory['candidate_identity']
    report.update(check='A', digest_kind='candidate', findings=[], errors=[],
                  files_read=list(inventory['texts']), skipped_files=inventory['skipped_files'],
                  runtime_references=[])
    texts = inventory['texts']
    surfaces = [json.loads(text)['result'] for name, text in texts.items() if name.startswith('cli-help/')]
    helps = {row['name']: row['usage'] for surface in surfaces for row in surface['commands']}
    top = '\n'.join(option for surface in surfaces for option in surface['global']['options'])
    global_flags = set(FLAGS.findall(top))
    files = {row['file'] for row in inventory['files']}
    urls = {}
    integration = None
    integration_error = None
    config = json.loads(Path(__file__).with_name('public-integrations.json').read_text())
    release_files = inventory.get('release_files', {})
    # Runtime paths resolve through package-owned instructions, rather than the
    # build runner's filesystem. Preserve the actual passage as evidence.
    runtime_paths = {}
    for paragraph in texts['README.md'].split('\n\n'):
        if re.search(r'installs|default|directory|reads|exists|hook|state', paragraph, re.I):
            for value in PATH.findall(paragraph):
                if value.startswith(('~/', 'skills/')):
                    runtime_paths[value] = paragraph


    def finding(name, quote, reason):
        row = dict(file=name, quote=quote, reason=reason)
        if row not in report['findings']:
            report['findings'].append(row)

    for name, content in texts.items():
        for match in RECORD.finditer(content):
            finding(name, match.group(), 'Internal record identifier in shipped text')
        for line in content.replace('\\\n', ' ').splitlines():
            for match in re.finditer(r'(?<![\w/-])(?:\./)?(?:bin/)?surf-ace\s+([^`\n]+)', line):
                quote = match.group()
                try:
                    tokens = shlex.split(match[1])
                except ValueError:
                    continue  # Wrapped prose; the reader also sees the complete file.
                while tokens and tokens[0] in ('--service', '--state-root', '--provider'):
                    tokens = tokens[2:]
                if not tokens or tokens[0].startswith('-'):
                    continue
                candidates = [key for key in helps if tokens[:len(key.split())] == key.split()]
                if tokens[0] in ('help', 'schema'):
                    continue  # Built-in documentation selectors exported by packaged help.
                if not candidates:
                    if not placeholder(tokens[0]):
                        finding(name, quote, 'Command absent from packaged CLI help')
                    continue
                command = max(candidates, key=len)
                allowed = global_flags | set(FLAGS.findall(helps[command]))
                for flag in FLAGS.findall(match[1]):
                    if flag not in allowed:
                        finding(name, quote, f'Flag {flag} absent from packaged command help')
            external_refs = re.findall(r'`(tightbeam\s+[^`]+)`', line)
            if 'Tightbeam' in content or 'tightbeam' in content:
                external_refs += re.findall(r'`((?:wake|cancel-wake)(?:\s+[^`]+)?)`', line)
            for reference in external_refs:
                if integration is None and integration_error is None:
                    try:
                        integration = proof(config)
                    except Exception as error:
                        integration_error = str(error)
                try:
                    if integration_error:
                        raise ValueError(integration_error)
                    evidence = resolve(reference, config, integration)
                    report['runtime_references'].append(dict(file=name, quote=reference,
                        reason='Command and flags resolve against a pinned public integration release', **evidence))
                except ValueError as error:
                    finding(name, reference, str(error))
            for server in re.finditer(r'(?<![\w/-])(?:bin/)?surf-ace-server(?:\s+([^`\n]+))?', line):
                # The packaged launcher carries its own usage string and is text,
                # so this proof uses the built bytes without starting a server.
                launchers = [(n, t) for n, t in texts.items() if n.endswith('/bin/surf-ace-server')]
                if not launchers:
                    finding(name, server[0], 'Server command absent from candidate')
                else:
                    usage = re.search(r'usage: surf-ace-server ([^"\n]+)', launchers[0][1])
                    if not usage or any(f not in FLAGS.findall(usage[1]) for f in FLAGS.findall(server[0])):
                        finding(name, server[0], 'Server flags absent from built launcher usage')
            for named in NAME.finditer(line):
                kind, value = named.groups()
                if not placeholder(value) and not (kind == 'skill' and value == 'surf-ace'):
                    finding(name, named.group(), f'{kind} does not resolve in this package')
            for value in PATH.findall(line) + [x for x in LINK.findall(line) if not re.match(r'[a-z]+:|#', x)]:
                value = value.split('#')[0]
                if value.startswith('./bin/'):
                    value = value.split()[0]
                if not value or placeholder(value):
                    continue
                relative = posixpath.normpath(str(Path(name).parent / value))
                if value in files or relative in files or value in release_files:
                    continue
                if value in runtime_paths:
                    report['runtime_references'].append(dict(file=name, quote=value,
                        reason='Customer runtime surface documented by packaged README' if value in runtime_paths else 'Customer Server API route, not a local file',
                        evidence=runtime_paths.get(value, line)))
                    continue
                finding(name, value, 'Path is absent from archive; needs a public documented runtime resolution or rewrite')
            for value in URL.findall(line):
                value = value.rstrip('.,;:')
                if placeholder(value):
                    continue
                host = urlsplit(value).hostname or ''
                if host.endswith(('.example', '.example.com', '.example.org', '.example.net')) or host in ('example.com', 'example.org', 'example.net'):
                    report['runtime_references'].append(dict(file=name, quote=value, reason='Reserved documentation example domain'))
                    continue
                try:
                    address = ipaddress.ip_address(host)
                    example = address.is_private or address.is_loopback
                    if address.version == 4:
                        example = example or address in ipaddress.ip_network('100.64.0.0/10')
                except ValueError:
                    example = host == 'localhost'
                if example:
                    report['runtime_references'].append(dict(file=name, quote=value, reason='Documented customer service address; not public web'))
                    continue
                archive_name = value.rsplit('/', 1)[-1]
                if value.startswith('https://github.com/clickety-clacks/surf-ace/releases/download/') and archive_name in release_files:
                    report['runtime_references'].append(dict(file=name, quote=value,
                        reason='Resolves to exact prepared release asset', sha256=release_files[archive_name]))
                    continue
                resolved = value
                if value not in urls:
                    try:
                        request = urllib.request.Request(resolved, headers={'User-Agent': 'customer-package-check'})
                        with urllib.request.urlopen(request, timeout=30) as response:
                            urls[value] = ('Link redirects to sign-in' if re.search(r'/(login|signin|sign-in)(?:[/?]|$)', response.geturl()) else None)
                    except Exception as error:
                        urls[value] = f'Public link does not resolve without signing in: {error}'
                if urls[value]:
                    finding(name, value, urls[value])
    report['public_links_checked'] = len(urls)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('inventory', type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--allowlist', type=Path, default=Path(__file__).with_name('allowlist.json'))
    args = parser.parse_args()
    report = check(json.loads(args.inventory.read_text()))
    report['inventory_sha256'] = digest(args.inventory)
    return finish(report, args.allowlist, args.output)


if __name__ == '__main__':
    raise SystemExit(main())
