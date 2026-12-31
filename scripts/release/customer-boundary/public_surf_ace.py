"""Actual help from an anonymously fetched, pinned public CLI package."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
from urllib.parse import quote
from public_reference import fetch


def proof(get=fetch):
    config = json.loads(Path(__file__).with_name('public-surf-ace.json').read_text())
    base = 'https://api.github.com/repos/' + config['repository']
    tag = quote(config['release_tag'], safe='')
    release = json.loads(get(base + '/releases/tags/' + tag))
    if release['tag_name'] != config['release_tag'] or release.get('draft'):
        raise ValueError('Surf Ace CLI proof requires a published release')
    obj = json.loads(get(base + '/git/ref/tags/' + tag))['object']
    while obj['type'] == 'tag':
        obj = json.loads(get(base + '/git/tags/' + obj['sha']))['object']
    if obj['type'] != 'commit' or obj['sha'] != config['commit']:
        raise ValueError('Surf Ace public tag differs from pinned commit')
    assets = {a['name']: a for a in release['assets']}
    blobs = {}
    for key in ('manifest', 'package'):
        asset = assets[config[key]]
        raw = get(asset['browser_download_url'])
        if hashlib.sha256(raw).hexdigest() != config[key + '_sha256']:
            raise ValueError('Surf Ace public ' + key + ' digest differs')
        blobs[key] = raw
    manifest = json.loads(blobs['manifest'])
    if manifest['source'] != dict(tag=config['release_tag'], commit=config['commit']):
        raise ValueError('Surf Ace manifest source differs')
    asset = next(a for a in manifest['assets'] if a['name'] == config['package'])
    if asset['sha256'] != config['package_sha256'] or asset['sizeBytes'] != len(blobs['package']):
        raise ValueError('Surf Ace manifest package differs')
    with tempfile.TemporaryDirectory() as directory:
        with tarfile.open(fileobj=io.BytesIO(blobs['package'])) as archive:
            archive.extractall(directory, filter='data')
        binary = str(Path(directory) / 'surf-ace-cli/bin/surf-ace')
        def run(*args):
            result = json.loads(subprocess.check_output([binary, *args], timeout=30))
            if not result['ok']:
                raise ValueError('Public CLI help failed')
            return result['result']
        surface = run('--help')
        entries = {row['name']: run('help', *row['name'].split()) for row in surface['commands']}
        for name, entry in entries.items():
            if entry['command']['name'] != name or entry['global'] != surface['global']:
                raise ValueError('Public per-command help identity differs')
    return dict(pin=config, release_url=release['html_url'],
                package_url=assets[config['package']]['browser_download_url'],
                manifest_url=assets[config['manifest']]['browser_download_url'],
                surface=surface, command_help=entries)
