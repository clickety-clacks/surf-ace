#!/usr/bin/env node
// Optional shared scaffolding during normal workspace installation.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const launcher = process.env.ORG_E2E_RUNNER;
if (launcher) {
  const root = path.resolve(process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url)));
  const projects = ['.', 'packages/allocator', 'packages/electron', 'packages/cli', 'packages/appliance', 'packages/ios'];
  for (const project of projects) {
    const result = spawnSync('python3', [launcher, 'init', path.resolve(root, project)], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
