"""Anonymous public, release-pinned command proof; never invoke an installed tool."""
import hashlib
import json
from pathlib import Path
import re
import urllib.request
from urllib.parse import quote


def fetch(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'customer-reference-check'}), timeout=30) as response:
        if re.search(r'/(login|signin|sign-in)(?:[/?]|$)', response.geturl()):
            raise ValueError('Public reference redirects to authentication')
        return response.read()


def proof(config, get=fetch):
    repo, tag, commit = (config[k] for k in ('repository', 'release_tag', 'commit'))
    base = 'https://api.github.com/repos/' + repo
    release = json.loads(get(base + '/releases/tags/' + quote(tag, safe='')))
    if release['tag_name'] != tag or release.get('draft'):
        raise ValueError('Integration proof must name a published public release')
    obj = json.loads(get(base + '/git/ref/tags/' + quote(tag, safe='')))['object']
    while obj['type'] == 'tag':
        obj = json.loads(get(base + '/git/tags/' + obj['sha']))['object']
    if obj['type'] != 'commit' or obj['sha'] != commit:
        raise ValueError('Public integration tag no longer identifies the pinned source')
    url = f'https://raw.githubusercontent.com/{repo}/{commit}/{config["source_path"]}'
    raw = get(url)
    if hashlib.sha256(raw).hexdigest() != config['source_sha256']:
        raise ValueError('Public integration source digest differs')
    source = raw.decode()
    template = re.search(r'const HELP_TEMPLATE: &str = r#"(.*?)"#;', source, re.S)
    if not template:
        raise ValueError('Cannot discover public CLI help template')
    entries = {}
    for command in config['commands']:
        match = re.search(r'^  ' + re.escape(command) + r'(?=\s|$)(.*?)(?=^  \S|\Z)', template[1], re.M | re.S)
        if not match:
            raise ValueError('Command absent from pinned public release help: ' + command)
        entries[command] = '  ' + command + match[1]
    return dict(source_url=url, source_sha256=config['source_sha256'], release_tag=tag,
                release_url=release['html_url'], commit=commit, commands=entries)


def resolve(reference, config, evidence):
    words = reference.removeprefix('tightbeam ').split()
    matches = [c for c in config['commands'] if words[:len(c.split())] == c.split()]
    if not matches:
        raise ValueError('Integration command absent from pinned public release help')
    command = max(matches, key=len)
    entry = evidence['commands'][command]
    flags = set(re.findall(r'--[a-z][a-z0-9-]*', entry))
    for flag in re.findall(r'--[a-z][a-z0-9-]*', reference):
        if flag not in flags:
            raise ValueError('Integration flag absent from pinned public command help: ' + flag)
    return {k:v for k,v in evidence.items() if k != 'commands'} | dict(
        command=command, help_entry_sha256=hashlib.sha256(entry.encode()).hexdigest())
