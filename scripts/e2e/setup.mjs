#!/usr/bin/env node
// Optional shared scaffolding during normal workspace installation.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { accessSync, constants, statSync } from 'node:fs';

const pathLauncher = () => {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.resolve(directory || '.', 'org-e2e');
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* This PATH entry does not supply the shared launcher. */ }
  }
};
const launcher = process.env.ORG_E2E_RUNNER || pathLauncher();
if (launcher) {
  const root = path.resolve(process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url)));
  const projects = ['.', 'packages/allocator', 'packages/electron', 'packages/cli', 'packages/appliance', 'packages/ios'];
  for (const project of projects) {
    const result = spawnSync('python3', [launcher, 'init', path.resolve(root, project)], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
