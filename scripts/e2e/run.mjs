#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
const target = process.argv[2];
const entries = {
  fleet: ['bash', 'scripts/e2e/linux.sh', 'fleet'],
  cli: ['bash', 'scripts/e2e/linux.sh', 'cli'],
  appliance: ['bash', 'scripts/e2e/linux.sh', 'appliance'],
  desktop: ['node', 'scripts/e2e/desktop.mjs'],
  iphone: ['python3', 'scripts/e2e/apple.py', 'iphone'],
  ipad: ['python3', 'scripts/e2e/apple.py', 'ipad'],
  visionos: ['python3', 'scripts/e2e/apple.py', 'visionos'],
};
if (!entries[target]) throw new Error(`Choose a journey: ${Object.keys(entries).join(', ')}`);
const evidence = path.resolve(process.argv[3] ?? `scratch/e2e/${target}`);
mkdirSync(evidence, { recursive: true });
const command = [...entries[target], evidence, ...(target === "ipad" ? ["--full-suite"] : [])];
const started = new Date().toISOString();
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const log = openSync(path.join(evidence, 'journey.log'), 'w');
const child = spawn(command[0], command.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
for (const [stream, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  stream.on('data', data => { writeFileSync(log, data); output.write(data); });
}
let interrupted;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  interrupted = signal;
  try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
});
child.on('error', error => { writeFileSync(log, String(error)); });
child.on('close', (code, signal) => {
  closeSync(log);
  const exitCode = code === null ? (interrupted === 'SIGINT' ? 130 : 143) : code < 0 ? 1 : code;
  writeFileSync(path.join(evidence, 'receipt.json'), JSON.stringify({
    target, revision, command: entries[target], started,
    finished: new Date().toISOString(), exitCode, signal: signal ?? interrupted ?? null,
    outcome: exitCode === 0 ? 'passed' : 'failed',
  }, null, 2) + '\n');
  process.exitCode = exitCode;
});
