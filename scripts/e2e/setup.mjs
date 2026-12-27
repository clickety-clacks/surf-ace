#!/usr/bin/env node
// Optional shared scaffolding during normal workspace installation.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { accessSync, constants, statSync, mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';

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
  const projects = new Map([
    ['.', null], ['packages/allocator', 'fleet'], ['packages/electron', 'desktop'],
    ['packages/cli', 'cli'], ['packages/appliance', 'appliance'],
    ['packages/ios', 'iphone,ipad,visionos'],
  ]);
  const initialize = (directory, stdio = 'inherit') => {
    const result = spawnSync('python3', [launcher, 'init', directory], { stdio });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Shared initializer exited ${result.status ?? result.signal}`);
  };
  let reference;
  const create = (file, content) => {
    try { writeFileSync(file, content, { flag: 'wx', mode: 0o755 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!reference) {
        reference = mkdtempSync(path.join(tmpdir(), 'surf-ace-scaffold-'));
        initialize(reference, 'pipe');
      }
      // Compare against the installed initializer, rather than recognizing
      // arbitrary authored shell text as a template.
      const stock = path.join(reference, 'org-e2e', path.basename(file));
      let original;
      try { original = readFileSync(stock, 'utf8'); }
      catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
      if (original !== undefined && readFileSync(file, 'utf8') === original) {
        writeFileSync(file, content);
      }
    }
  };
  try {
  for (const [project, targets] of projects) {
    // Let Ops upgrade its own earlier untouched starter format first.
    initialize(path.resolve(root, project));
    if (targets) {
      const folder = path.join(root, project, 'org-e2e');
      mkdirSync(folder, { recursive: true });
      create(path.join(folder, 'run'), `#!/bin/sh
set -eu
folder=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(CDPATH= cd -- "$folder/../../.." && pwd)
platform=\${1:?Supply linux or macos}
shift
export SURF_ACE_E2E_JOURNEY="$folder/journey.sh"
exec bash "$repo/org-e2e/run" "$platform" --target '${targets}' "$@"
`);
      create(path.join(folder, 'journey.sh'), `#!/bin/sh
set -eu
cd "$ORG_E2E_WORK"
tar -xzf "$ORG_E2E_INPUTS/source.tar.gz"
exec bash source/org-e2e/journey.sh
`);
    }
  }
  } finally {
    if (reference) rmSync(reference, { recursive: true, force: true });
  }
}
