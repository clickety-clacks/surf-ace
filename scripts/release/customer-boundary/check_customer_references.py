#!/usr/bin/env python3
"""Check A: resolve references in built customer documentation and exported help."""
import argparse
import hashlib
import ipaddress
import json
from pathlib import Path
import posixpath
import re
import shlex
from urllib.parse import quote as urlquote, urlsplit

from customer_boundary import digest, finish
from public_reference import fetch, proof, resolve
from public_surf_ace import proof as surf_ace_proof

RECORD = re.compile(r'\b(?:wi|asg|att|art|dr|s)_[0-9a-f]{8}(?:-[0-9a-f-]{27,})?\b')
FLAGS = re.compile(r'(?<![\w-])--[a-z][a-z0-9-]*')
URL = re.compile(r'''https?://(?:<[^>\s]+>|[^\s<>`"'\)\]])+''')
LINK = re.compile(r'\[[^\]]*\]\(([^\s)]+)\)')
NAME = re.compile(r'\b(skill|role|rule)\s+[`"]([a-z][\w.:-]*)[`"]')
APPLE_DIRECTORIES = 'https://developer.apple.com/library/archive/documentation/FileManagement/Conceptual/FileSystemProgrammingGuide/FileSystemOverview/FileSystemOverview.html'
# SHA-256 of lowercase org host names, matched against whole host labels
# (letters, digits, inner hyphens); names stay out of public source.
PRIVATE_NAMES = {
    '2c8c4f00dee0bb25cb5cda2ef243456e7fa9a11dbb37a24b159d3c35177a0393',
    '34831eccb70007e3ed06bb8ba0e2c80e661c440d09fb6513c96cd1fdeb5c57cc',
    '425f582e5c8a6b5a980f2cfe36b5f057b8052c7ba70ff2c9802c8f5ccf2178af',
    '833dc869548f1c4cf789a9fed733def2aae92697070cb31066b883ea6f91d4aa',
    '8b3d8d8d557b66d3a2524117171e1ad4cb6affb18b29f5ef2196755736d649ef',
    'b6ff9914366deb5d4d4a43d7d44c85ec462977d28600694816168ff707ade897',
    'c0d93ea09e20eb4c5ca5b8f26dead01bd67c5599fadc8ceb44ba7e24d48722fc',
    'c6c2307ac025abfed680cb646bc38ca3c3d6e02662a0f2faa143dcff22268a49',
    'c9bc5884fe86a6255d97633cb65e61d4a73f7eca69206fdfdc692d5bc6c6ec67',
    'd2f447346a412ee95872a46a3e2fa1348d08af52ff6ab3edd4dc48ed30c8660a',
    'e5f3fb38acf855bcada5710aad0bb6ef29e18a4a71e646df138d4e0fa88c66c2',
    'fe05771a3d1c86c1f2849cb099d8f5377f65e461ba999dbacf8337cdd501743e',
}


def placeholder(value):
    return bool(re.search(r'<[^>]*>|\$[\w{]|\{[^}]+\}', value))


def code_fragments(content):
    # Markdown fences and inline spans only. Prose mentioning the executable is
    # not a command, and JavaScript backticks never enter this documentation set.
    fences = re.compile(r'^\s*```[^\n]*\n(.*?)^\s*```\s*$', re.M | re.S)
    for match in fences.finditer(content):
        yield from match[1].replace('\\\n', ' ').splitlines()
    prose = fences.sub('', content)
    yield from re.findall(r'(?<!`)`([^`\n]+)`(?!`)', prose)


def check(inventory):
    report = {key: inventory[key] for key in ('package_file', 'package_sha256', 'source_commit')}
    report.update(candidate_identity=inventory['candidate_identity'], check='A', digest_kind='candidate',
                  findings=[], errors=[], files_read=list(inventory['texts']),
                  skipped_files=inventory['skipped_files'], runtime_references=[])
    texts = inventory['texts']
    surfaces = [json.loads(text)['result'] for name, text in texts.items() if name.startswith('cli-help/')]
    helps = {row['name']: row['usage'] for surface in surfaces for row in surface['commands']}
    apple_proof = inventory.get('public_surf_ace')
    if apple_proof is not None:
        try:
            if not any(name.endswith('.app/SurfAceOperatingSkill/SKILL.md') for name in texts):
                raise ValueError('Public CLI proof requires an Apple bundle inventory')
            if surfaces:
                raise ValueError('Public CLI proof is only for Apple inventories without packaged CLI help')
            if surf_ace_proof() != apple_proof:
                raise ValueError('Inventoried public Surf Ace proof differs from public release')
            surfaces = [apple_proof['surface']]
            helps = {name: row['command']['usage'] for name, row in apple_proof['command_help'].items()}
            report['public_surf_ace'] = apple_proof
        except Exception as error:
            report['errors'].append(str(error))
    global_flags = {'--help'} | {flag for surface in surfaces for option in surface['global']['options'] for flag in FLAGS.findall(option)}
    files = {row['file']: row for row in inventory['files']}
    release_files = inventory.get('release_files', {})
    links = {}
    integration = None
    integration_error = None
    config = json.loads(Path(__file__).with_name('public-integrations.json').read_text())

    def finding(name, passage, reason):
        row = dict(file=name, quote=passage, reason=reason)
        if row not in report['findings']:
            report['findings'].append(row)

    def resolved(name, passage, reason, **evidence):
        row = dict(file=name, quote=passage, reason=reason, **evidence)
        if row not in report['runtime_references']:
            report['runtime_references'].append(row)

    def public(url):
        if url not in links:
            try:
                raw = fetch(url)
                links[url] = dict(sha256=hashlib.sha256(raw).hexdigest())
            except Exception as error:
                links[url] = dict(error=str(error))
        if 'error' in links[url]:
            raise ValueError('Public reference does not resolve without signing in: ' + links[url]['error'])
        return links[url]

    def path_reference(name, value, source_link=False):
        value = value.split('#')[0]
        if not value or placeholder(value):
            return
        candidates = {value, posixpath.normpath(posixpath.join(posixpath.dirname(name), value))}
        if '!/' in name:
            archive, member = name.split('!/', 1)
            root = member.split('/', 1)[0]
            candidates.add(archive + '!/' + posixpath.normpath(posixpath.join(root, value)))
        suffix = '/' + value.removeprefix('./')
        matches = [key for key in files if key in candidates or (not value.startswith(('/', '../', '~/')) and key.endswith(suffix))]
        if value in release_files:
            resolved(name, value, 'Exact candidate release asset', sha256=release_files[value])
        elif matches:
            resolved(name, value, 'Path resolves to built archive member', members=[files[k] for k in sorted(matches)])
        elif value in inventory.get('runtime_paths', {}):
            resolved(name, value, 'Runtime prerequisite declared by packaged service configuration', **inventory['runtime_paths'][value])
        elif value == '/Applications' and any('macos' in f for f in release_files):
            try:
                evidence = public(APPLE_DIRECTORIES)
                resolved(name, value, 'Standard macOS installation directory documented by Apple', url=APPLE_DIRECTORIES, **evidence)
            except ValueError as error:
                finding(name, value, str(error))
        elif name == 'README.md' and source_link:
            # README belongs to the pinned public product source, rather than an
            # unpacked archive root. Resolve its repo-relative links there.
            target = posixpath.normpath(value).lstrip('/')
            url = 'https://raw.githubusercontent.com/clickety-clacks/surf-ace/' + inventory['source_commit'] + '/' + urlquote(target, safe='/')
            try:
                resolved(name, value, 'README link resolves against pinned public product source', url=url, **public(url))
            except ValueError as error:
                finding(name, value, str(error))
        else:
            finding(name, value, 'Path is absent from archive; needs a public documented runtime resolution or rewrite')

    for name, content in texts.items():
        # Apple A checks the archived guide. The pinned README is separate
        # source context for B, rather than an Apple package member.
        if name == 'README.md' and report.get('public_surf_ace'):
            context = inventory.get('public_readme', {})
            if (context.get('source_commit') != inventory['source_commit'] or
                    context.get('sha256') != hashlib.sha256(content.encode()).hexdigest()):
                report['errors'].append('Apple public README context identity differs')
            report['files_read'].remove(name)
            continue
        for match in RECORD.finditer(content):
            finding(name, match.group(), 'Internal record identifier in shipped text')
        for token in re.findall(r'[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?', content):
            if hashlib.sha256(token.lower().encode()).hexdigest() in PRIVATE_NAMES:
                finding(name, token, 'Internal host name in shipped text')
        fragments = list(code_fragments(content))
        for fragment in fragments:
            code = fragment.strip().removeprefix('$ ')
            native = re.match(r'(?:\./)?(?:bin/)?surf-ace(?=\s|$)(.*)', code)
            if native is None and any(code == key or code.startswith(key + ' ') for key in helps):
                native = re.match(r'(.*)', code)
            if native:
                try:
                    tokens = shlex.split(native[1])
                except ValueError:
                    finding(name, code, 'Cannot parse documented command')
                    continue
                while tokens and tokens[0] in ('--service', '--state-root', '--provider'):
                    tokens = tokens[2:]
                if not tokens or tokens == ['--help']:
                    if apple_proof is not None and report.get('public_surf_ace'):
                        resolved(name, code, 'Global help from pinned public Surf Ace package',
                                 pin=apple_proof['pin'])
                    continue
                if tokens[0] in ('help', 'schema'):
                    target = ' '.join(tokens[1:])
                    if target and not placeholder(target) and not target.isupper() and not any(k == target or k.startswith(target + ' ') for k in helps):
                        finding(name, code, 'Documentation selector absent from packaged CLI help')
                    continue
                choices = [key for key in helps if tokens[:len(key.split())] == key.split()]
                if not choices:
                    if not placeholder(tokens[0]):
                        finding(name, code, 'Command absent from packaged CLI help')
                else:
                    command = max(choices, key=len)
                    allowed = global_flags | set(FLAGS.findall(helps[command]))
                    if apple_proof is not None and report.get('public_surf_ace'):
                        entry = apple_proof['command_help'][command]
                        resolved(name, code, 'Command resolves against pinned public Surf Ace package help',
                                 command=command, pin=apple_proof['pin'],
                                 help_entry_sha256=hashlib.sha256(json.dumps(entry, sort_keys=True).encode()).hexdigest())
                    for flag in FLAGS.findall(native[1]):
                        if flag not in allowed:
                            finding(name, code, f'Flag {flag} absent from packaged command help')
            if re.match(r'(?:tightbeam\s+|wake(?:\s|$)|cancel-wake(?:\s|$))', code):
                if integration is None and integration_error is None:
                    try:
                        integration = proof(config)
                    except Exception as error:
                        integration_error = str(error)
                try:
                    if integration_error:
                        raise ValueError(integration_error)
                    resolved(name, code, 'Command and flags resolve against pinned public integration release', **resolve(code, config, integration))
                except ValueError as error:
                    finding(name, code, str(error))
            server = re.match(r'(?:\./)?(?:bin/)?surf-ace-server(?=\s|$)(.*)', code)
            if server:
                surface = inventory.get('command_surfaces', {}).get('surf-ace-server')
                arguments = server[1].strip().split()
                if (surface is None or
                        (arguments and arguments[0] != surface['usage'].lstrip('[').split()[0]) or
                        any(flag not in FLAGS.findall(surface['usage']) for flag in FLAGS.findall(server[1]))):
                    finding(name, code, 'Server command/flags absent from built launcher usage')
                else:
                    resolved(name, code, 'Command resolves against built server launcher usage', **surface)
            if re.match(r'^(?:~/|/|\./|\.\./|skills/|docs/)', code):
                # An executable path followed by arguments refers to that path,
                # while documented filenames may themselves contain spaces.
                value = code.split()[0] if re.match(r'^\S+\s+--?', code) or code.startswith('./bin/') else code
                path_reference(name, value)
        for kind, value in NAME.findall(content):
            if not placeholder(value) and not (kind == 'skill' and value == 'surf-ace'):
                finding(name, f'{kind} `{value}`', f'{kind} does not resolve in this package')
        for value in LINK.findall(content):
            if not re.match(r'[a-z]+:|#', value):
                path_reference(name, value, source_link=True)
        for value in URL.findall(content):
            value = value.rstrip('.,;:')
            if placeholder(value):
                continue
            try:
                host = urlsplit(value).hostname or ''
                example = host == 'localhost' or host in ('example.com', 'example.org', 'example.net') or host.endswith(('.example', '.example.com', '.example.org', '.example.net'))
                try:
                    address = ipaddress.ip_address(host)
                    example = example or address.is_private or address.is_loopback
                except ValueError:
                    pass
                tag = inventory['candidate_identity'].get('source', {}).get('tag')
                prefix = 'https://github.com/clickety-clacks/surf-ace/releases/download/' + urlquote(tag or '', safe='') + '/'
                candidate_name = value[len(prefix):] if tag and value.startswith(prefix) else None
                if candidate_name in release_files:
                    resolved(name, value, 'Resolves to exact prepared release asset', sha256=release_files[candidate_name])
                elif example:
                    resolved(name, value, 'Documentation example or local customer service address')
                else:
                    resolved(name, value, 'Public URL resolves without authentication', **public(value))
            except (ValueError, OSError) as error:
                finding(name, value, str(error))
    report['public_links_checked'] = len(links)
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
