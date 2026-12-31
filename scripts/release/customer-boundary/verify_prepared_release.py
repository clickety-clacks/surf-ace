#!/usr/bin/env python3
"""Recover the exact successful prepare handoff before using the existing publisher."""
import argparse
import json
import os
from pathlib import Path
import re
import urllib.request
import uuid

ENV_KEYS = set('CANDIDATE_ARTIFACT_ID UPGRADE_FIRST_COMMIT UPGRADE_FIRST_RUN UPGRADE_FIRST_ARTIFACT_ID PRODUCT_COMMIT PRODUCT_TAG PRODUCT_VERSION TOOLING_TAG HAS_LINUX HAS_MACOS COMPONENTS LINUX_STATUS MACOS_STATUS SKILL_STATUS IOS_TEST_STATE IOS_TEST_BUILD_A IOS_TEST_BUILD_B ALL_ASSETS_COMPARE_STATE VERSION_NAME_MISMATCH CUSTOMER_BOUNDARY_ARTIFACT_ID UPGRADE_LINUX_ARTIFACT_ID UPGRADE_MACOS_ARTIFACT_ID'.split())


def verify(record, run_id, artifact_id, product_commit, repository, tooling_commit, product_tag, tooling_tag, get):
    env = record['environment']
    if (record['schema'] != 1 or record['prepare_run_id'] != run_id or record['repository'] != repository or
            record['tooling_commit'] != tooling_commit or set(env) != ENV_KEYS or
            env['PRODUCT_COMMIT'] != product_commit or env['PRODUCT_TAG'] != product_tag or
            env['TOOLING_TAG'] != tooling_tag or not all(isinstance(v, str) for v in env.values())):
        raise ValueError('Qualification differs from selected source/tooling/repository/run')
    attempt = record['prepare_attempt']
    if not re.fullmatch('[0-9]+', attempt):
        raise ValueError('Invalid prepare attempt')
    prefix = f'repos/{repository}/actions'
    run = get(f'{prefix}/runs/{run_id}')
    workflow = get(f'{prefix}/workflows/{run["workflow_id"]}')
    if (run['head_sha'] != tooling_commit or run['event'] != 'workflow_dispatch' or
            run['status'] != 'completed' or workflow['path'] != '.github/workflows/release-tightbeam.yml'):
        raise ValueError('Prepare run is not the selected completed immutable release workflow')
    jobs = []
    page = 1
    while True:
        rows = get(f'{prefix}/runs/{run_id}/attempts/{attempt}/jobs?per_page=100&page={page}')['jobs']
        jobs.extend(rows)
        if len(rows) < 100:
            break
        page += 1
    qualifiers = [job for job in jobs if job['name'] == 'qualify']
    if len(qualifiers) != 1 or qualifiers[0]['conclusion'] != 'success':
        raise ValueError('Prepare did not finish the existing qualification gate successfully')
    expected = {artifact_id: f'release-qualification-attempt-{attempt}',
                env['CANDIDATE_ARTIFACT_ID']: f'tightbeam-release-candidate-attempt-{attempt}',
                env['CUSTOMER_BOUNDARY_ARTIFACT_ID']: f'customer-boundary-qualified-attempt-{attempt}',
                env['UPGRADE_LINUX_ARTIFACT_ID']: None, env['UPGRADE_MACOS_ARTIFACT_ID']: None}
    if len(expected) != 5:
        raise ValueError('Qualification must identify its distinct retained artifacts')
    for identifier, name in expected.items():
        if not re.fullmatch('[0-9]+', identifier):
            raise ValueError('Invalid retained artifact ID')
        artifact = get(f'{prefix}/artifacts/{identifier}')
        if (artifact['expired'] or str(artifact['workflow_run']['id']) != run_id or
                artifact['workflow_run']['head_sha'] != tooling_commit or
                (name and artifact['name'] != name)):
            raise ValueError('Artifact does not belong to exact qualified prepare run')
    if (env['HAS_LINUX'], env['HAS_MACOS'], env['IOS_TEST_STATE']) != ('true', 'true', 'passed'):
        raise ValueError('Qualification lacks required platform results')
    return {**env, 'PREPARED_RUN_ID': run_id}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('record', type=Path)
    for name in ('run-id', 'artifact-id', 'product-commit'):
        p.add_argument('--' + name, required=True)
    a = p.parse_args()
    def get(path):
        request = urllib.request.Request('https://api.github.com/' + path, headers={
            'Authorization': 'Bearer ' + os.environ['GH_TOKEN'], 'Accept': 'application/vnd.github+json'})
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)
    env = verify(json.loads(a.record.read_text()), a.run_id, a.artifact_id, a.product_commit,
                 os.environ['GITHUB_REPOSITORY'], os.environ['GITHUB_SHA'],
                 os.environ['PRODUCT_TAG'], os.environ['TOOLING_TAG'], get)
    with open(os.environ['GITHUB_ENV'], 'a') as stream:
        for name, value in env.items():
            delimiter = 'prepared_' + uuid.uuid4().hex
            stream.write(f'{name}<<{delimiter}\n{value}\n{delimiter}\n')
    print('Verified exact prepared run, qualification and retained artifact identities')

if __name__ == '__main__':
    main()
