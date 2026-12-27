#!/usr/bin/env node
// Run inside the job-owned Linux container supplied by the E2E runner.
// DESIGN.md §§2, 3 and 15: content display, pane targeting, history and input.
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const evidence = resolve(process.argv[2] ?? 'e2e-results/desktop');
await mkdir(evidence, { recursive: true });
const log = createWriteStream(join(evidence, 'desktop.log'));
const started = new Date().toISOString();
let active;
let cancelled;
const env = { ...process.env };
// An inherited product setting must never attach this fixture to an appliance,
// installed package, live fleet or a pre-existing database.
for (const key of Object.keys(env)) {
  if (key.startsWith('SURF_ACE_') || ['DATABASE_URL', 'WITNESS_DATABASE_URL', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
}
Object.assign(env, {
  SURF_ACE_BUILD_VERSION: '0.0.0-e2e',
  SURF_ACE_BUILD_COMMIT: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  SURF_ACE_TEST_SERVICE: join(root, 'packages/allocator/dist/main.js'),
  SURF_ACE_TEST_CLI: join(root, 'packages/cli/target/debug/surf-ace'),
  SURF_ACE_TEST_XDOTOOL: 'xdotool',
  SURF_ACE_TEST_MOUSE: 'xdotool',
  // The disposable container is the sandbox for this Linux Chromium exercise.
  SURF_ACE_TEST_UNSANDBOXED: '1',
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  cancelled = signal;
  if (active?.pid) {
    try { process.kill(-active.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
});

function run(binary, args, cwd = root) {
  if (cancelled) throw new Error(`Cancelled by ${cancelled}`);
  return new Promise((resolveRun, reject) => {
    const child = spawn(binary, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    active = child;
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log.write(data); process.stdout.write(data); });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      active = undefined;
      if (code === 0 && !cancelled) resolveRun();
      else reject(new Error(`${binary} exited ${signal ?? code}${cancelled ? ` (${cancelled})` : ''}`));
    });
  });
}

let result = 'failed';
let error;
try {
  await run('pnpm', ['--filter', '@surf-ace/protocol', 'build']);
  await run('pnpm', ['--filter', '@surf-ace/allocator', 'build']);
  await run('pnpm', ['--filter', '@surf-ace/electron', 'build']);
  await run('cargo', ['build', '--locked', '--manifest-path', 'packages/cli/Cargo.toml']);
  await run('bash', [join(root, 'scripts/release/with-qualification-postgres.sh'),
    'xvfb-run', '--auto-servernum', '--server-args=-screen 0 1600x1200x24',
    process.execPath, 'proof/exercise.mjs', join(evidence, 'journey')], join(root, 'packages/electron'));
  await run('bash', [join(root, 'scripts/release/with-qualification-postgres.sh'),
    'xvfb-run', '--auto-servernum', '--server-args=-screen 0 1600x1200x24',
    process.execPath, 'proof/narrow-controls.mjs', join(evidence, 'narrow')], join(root, 'packages/electron'));
  result = 'passed';
} catch (failure) {
  error = failure.message;
  console.error(error);
  process.exitCode = cancelled === 'SIGINT' ? 130 : cancelled ? 143 : 1;
} finally {
  await writeFile(join(evidence, 'desktop-result.json'), JSON.stringify({
    target: 'desktop', result, started, finished: new Date().toISOString(), error,
    journey: 'Real CLI and fleet drive Chromium protected content, PDF captures, pane history and restart; private X11 input and annotation delivery.',
    specification: 'DESIGN.md content display, pane targeting, history and user input requirements',
  }, null, 2) + '\n');
  log.end();
}
