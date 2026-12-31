#!/usr/bin/env python3
"""Inventory an exact exported IPA and its owner-supplied archive/build identity."""
import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import zipfile
from customer_boundary import digest
from public_surf_ace import proof
from public_reference import fetch


def inventory(ipa, identity):
    result = dict(schema=1, package_file=ipa.name, package_sha256=digest(ipa),
                  source_commit=identity['source']['commit'], candidate_identity=identity,
                  files=[], texts={}, skipped_files=[], release_files={})
    if identity['ipa_sha256'] != result['package_sha256']:
        raise ValueError('IPA differs from exact build identity')
    with zipfile.ZipFile(ipa) as archive:
        names = [n for n in archive.namelist() if not n.endswith('/')]
        skills = [n for n in names if n.endswith('.app/SurfAceOperatingSkill/SKILL.md')]
        if len(skills) != 1:
            raise ValueError('Expected one embedded operating skill')
        skill = skills[0]
        root = skill.removesuffix('SurfAceOperatingSkill/SKILL.md')
        manifest_name = root + 'SurfAceOperatingSkill/manifest.json'
        manifest_bytes = archive.read(manifest_name)
        manifest = json.loads(manifest_bytes)
        skill_hash = hashlib.sha256(archive.read(skill)).hexdigest()
        if (skill_hash != manifest['operatingSkill']['sha256'] or
                skill_hash != identity['skill_sha256'] or
                hashlib.sha256(manifest_bytes).hexdigest() != identity['embedded_manifest_sha256'] or
                manifest['xcodeCloudCommit'] != result['source_commit'] or
                manifest['xcodeCloudBuildId'] != identity['cloud_run_id'] or
                manifest['xcodeCloudWorkflowId'] != identity['cloud_workflow_id'] or
                str(manifest['xcodeCloudBuildNumber']) != str(identity['processed_build'])):
            raise ValueError('Embedded skill/manifest differs from archive/build identity')
        info = plistlib.loads(archive.read(root + 'Info.plist'))
        if (info['CFBundleIdentifier'] != identity['bundle_id'] or
                info['CFBundleShortVersionString'] != identity['version'] or
                str(info['CFBundleVersion']) != str(identity['processed_build'])):
            raise ValueError('Exported app differs from processed build identity')
        for name in names:
            data = archive.read(name)
            result['files'].append(dict(file=name, sha256=hashlib.sha256(data).hexdigest()))
            leaf = Path(name).name
            if name == manifest_name or leaf == 'surf-ace-source-revision.txt':
                reason = 'Embedded build identity metadata'
            elif '/Frameworks/' in name or leaf.startswith('OFL-') or 'LICENSE' in leaf:
                reason = 'Third-party runtime or license notice'
            elif name == skill or Path(name).suffix.lower() in ('.md', '.markdown', '.rst', '.adoc', '.txt'):
                result['texts'][name] = data.decode()
                continue
            else:
                reason = 'App runtime asset, signature or dependency metadata'
            result['skipped_files'].append(dict(file=name, reason=reason))
    # README supplies outside-reader context; it is not shipped in this IPA.
    readme_url = ('https://raw.githubusercontent.com/clickety-clacks/surf-ace/' +
                  result['source_commit'] + '/README.md')
    readme = fetch(readme_url)
    result['texts']['README.md'] = readme.decode()
    result['public_readme'] = dict(source_commit=result['source_commit'], url=readme_url,
                                   sha256=hashlib.sha256(readme).hexdigest(),
                                   purpose='Context from pinned public source')
    result['public_surf_ace'] = proof()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ipa', type=Path)
    parser.add_argument('--identity', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    args.output.write_text(json.dumps(inventory(args.ipa, json.loads(args.identity.read_text())), indent=2) + '\n')

if __name__ == '__main__':
    main()
