// The normal install lifecycle must prepare shared journeys when configured,
// while public installs remain independent of the organization's launcher.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const projects = ['.', 'packages/allocator', 'packages/electron', 'packages/cli', 'packages/appliance', 'packages/ios'];
const sharedRunner = process.env.ORG_E2E_RUNNER;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'surf ace setup '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'scripts/e2e'), { recursive: true });
  await cp(join(repo, 'scripts/e2e'), join(root, 'scripts/e2e'), { recursive: true });
  await mkdir(join(root, 'org-e2e'));
  for (const name of ['run', 'journey.sh']) await cp(join(repo, 'org-e2e', name), join(root, 'org-e2e', name));
  // Keep the real lifecycle declaration. Empty workspace directories avoid
  // installing unrelated product dependencies for this setup journey.
  await cp(join(repo, 'package.json'), join(root, 'package.json'));
  await cp(join(repo, 'pnpm-workspace.yaml'), join(root, 'pnpm-workspace.yaml'));
  for (const project of projects) await mkdir(join(root, project), { recursive: true });
  return root;
}

function install(root, runner, extraEnv = {}) {
  const env = { ...process.env, CI: 'true', ...extraEnv };
  delete env.ORG_E2E_RUNNER;
  if (runner) env.ORG_E2E_RUNNER = runner;
  return spawnSync('pnpm', ['install', '--offline', '--lockfile=false', '--ignore-scripts=false'], {
    cwd: root, env, encoding: 'utf8', timeout: 60_000,
  });
}

function passed(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

test('ordinary public install succeeds without a shared launcher or generated scaffolds', async t => {
  const root = await fixture(t);
  passed(install(root));
  for (const project of projects.slice(1)) {
    await assert.rejects(stat(join(root, project, 'org-e2e')), { code: 'ENOENT' });
  }
});

async function recordingLauncher(root, filename = 'launcher fixture.py') {
  const launcher = join(root, filename);
  await mkdir(dirname(launcher), { recursive: true });
  await writeFile(launcher, `#!/usr/bin/env python3
import json, os, pathlib, sys, tarfile
record = {'args': sys.argv[1:]}
if sys.argv[1] == 'run':
    inputs = pathlib.Path(sys.argv[2]) / 'org-e2e' / 'inputs'
    record['targets'] = (inputs / 'targets').read_text().splitlines()
    record['journey'] = (inputs.parent / 'journey.sh').read_text()
    with tarfile.open(inputs / 'source.tar.gz') as archive:
        record['hasAdapter'] = 'source/scripts/e2e/run.mjs' in archive.getnames()
with pathlib.Path(os.environ['SETUP_CALLS']).open('a') as out:
    out.write(json.dumps(record) + '\\n')
`);
  await chmod(launcher, 0o755);
  return launcher;
}

test('PATH discovery initializes and each generated entry dispatches its product targets', async t => {
  const root = await fixture(t);
  await recordingLauncher(root, 'bin/org-e2e');
  const calls = join(root, 'dispatch.jsonl');
  const env = { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH, SETUP_CALLS: calls };
  delete env.ORG_E2E_RUNNER;
  passed(install(root, undefined, env));
  const records = async () => (await readFile(calls, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual((await records()).map(record => record.args),
    projects.map(project => ['init', resolve(root, project)]));
  for (const args of [['init', '--quiet'], ['add', '.'],
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture source']]) {
    passed(spawnSync('git', args, { cwd: root, env, encoding: 'utf8' }));
  }
  const mappings = [
    ['allocator', 'linux', ['fleet']], ['electron', 'linux', ['desktop']],
    ['cli', 'linux', ['cli']], ['appliance', 'linux', ['appliance']],
    ['ios', 'macos', ['iphone', 'ipad', 'visionos']],
  ];
  for (const [project, platform, targets] of mappings) {
    passed(spawnSync('bash', [join(root, 'packages', project, 'org-e2e/run'), platform, '--wait', '60'],
      { cwd: root, env, encoding: 'utf8', timeout: 60_000 }));
    const dispatched = (await records()).at(-1);
    assert.deepEqual(dispatched.args.slice(2), [platform, '--wait', '60']);
    assert.deepEqual(dispatched.targets, targets);
    assert.equal(dispatched.hasAdapter, true, 'The committed native adapter travels with the inputs');
    assert.equal(dispatched.journey, await readFile(join(root, 'packages', project, 'org-e2e/journey.sh'), 'utf8'));
  }
  const custom = '#!/bin/sh\nprintf "custom CLI journey\\n"\n';
  await writeFile(join(root, 'packages/cli/org-e2e/journey.sh'), custom);
  passed(install(root, undefined, env));
  passed(spawnSync('bash', [join(root, 'packages/cli/org-e2e/run'), 'linux'],
    { cwd: root, env, encoding: 'utf8', timeout: 60_000 }));
  assert.equal((await records()).at(-1).journey, custom, 'Normal entry stages the preserved custom journey');
});

test('ordinary install initializes each product root and reports launcher failures', async t => {
  const root = await fixture(t);
  const launcher = join(root, 'launcher fixture.py');
  const calls = join(root, 'calls.jsonl');
  // This is an external-command contract fixture, not a simulated product pass.
  await writeFile(launcher, `import json, pathlib, sys
with pathlib.Path(__file__).with_name('calls.jsonl').open('a') as out:
    out.write(json.dumps(sys.argv[1:]) + '\\n')
`);
  const pathLauncher = join(root, 'bin/org-e2e');
  await mkdir(dirname(pathLauncher), { recursive: true });
  await writeFile(pathLauncher, "raise RuntimeError('explicit launcher must take precedence over PATH')\n");
  await chmod(pathLauncher, 0o755);
  passed(install(root, launcher, { PATH: join(root, 'bin') + ':' + process.env.PATH }));
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n').map(JSON.parse),
    projects.map(project => ['init', resolve(root, project)]));
  await writeFile(launcher, "import sys\nprint('fixture initializer failed', file=sys.stderr)\nsys.exit(7)\n");
  const failed = install(root, launcher);
  assert.ifError(failed.error);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout + failed.stderr, /fixture initializer failed/);
});

test('install upgrades a real preinitialized scaffold and repeat installs preserve owned journeys', {
  skip: !sharedRunner && 'Set ORG_E2E_RUNNER to exercise the installed shared initializer',
}, async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'org-e2e'), { recursive: true });
  const aggregate = '#!/bin/sh\nprintf "existing aggregate journey\\n"\n';
  await writeFile(join(root, 'org-e2e/journey.sh'), aggregate);
  const cli = join(root, 'packages/cli');
  passed(spawnSync('python3', [sharedRunner, 'init', cli], { encoding: 'utf8' }));
  const stockJourney = await readFile(join(cli, 'org-e2e/journey.sh'), 'utf8');
  passed(install(root, sharedRunner));
  for (const project of projects) {
    for (const file of ['run', 'journey.sh']) {
      assert.ok((await readFile(join(root, project, 'org-e2e', file), 'utf8')).length > 0);
    }
    assert.ok((await stat(join(root, project, 'org-e2e/inputs'))).isDirectory());
  }
  assert.equal(await readFile(join(root, 'org-e2e/journey.sh'), 'utf8'), aggregate);
  assert.notEqual(await readFile(join(cli, 'org-e2e/journey.sh'), 'utf8'), stockJourney);
  // Invoke the upgraded entry through the real aggregate packaging boundary.
  // A recording allocation launcher keeps this setup test out of the test pool.
  const launcher = await recordingLauncher(root);
  const calls = join(root, 'upgrade-dispatch.jsonl');
  const env = { ...process.env, ORG_E2E_RUNNER: launcher, SETUP_CALLS: calls };
  for (const args of [['init', '--quiet'], ['add', '.'],
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture source']]) {
    passed(spawnSync('git', args, { cwd: root, env, encoding: 'utf8' }));
  }
  passed(spawnSync('bash', [join(cli, 'org-e2e/run'), 'linux'],
    { cwd: root, env, encoding: 'utf8', timeout: 60_000 }));
  const dispatched = JSON.parse((await readFile(calls, 'utf8')).trim());
  assert.deepEqual(dispatched.targets, ['cli']);
  assert.equal(dispatched.hasAdapter, true);
  assert.equal(dispatched.journey, await readFile(join(cli, 'org-e2e/journey.sh'), 'utf8'));
  const owned = '#!/bin/sh\nprintf "existing CLI journey\\n"\n';
  await writeFile(join(root, 'packages/cli/org-e2e/journey.sh'), owned);
  await writeFile(join(root, 'packages/cli/org-e2e/run'), owned);
  passed(install(root, sharedRunner));
  assert.equal(await readFile(join(root, 'org-e2e/journey.sh'), 'utf8'), aggregate);
  assert.equal(await readFile(join(root, 'packages/cli/org-e2e/journey.sh'), 'utf8'), owned);
  assert.equal(await readFile(join(root, 'packages/cli/org-e2e/run'), 'utf8'), owned);
});
